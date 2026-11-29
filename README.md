# Hearthy

**Ask questions about your own documents, answered by a local LLM, with citations.
No API keys, and nothing leaves your machine.**

[![CI](https://github.com/yottooo/hearthy/actions/workflows/ci.yml/badge.svg)](https://github.com/yottooo/hearthy/actions/workflows/ci.yml)
![Node 24+](https://img.shields.io/badge/node-24%2B-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Postgres + pgvector](https://img.shields.io/badge/Postgres-pgvector-4169E1?logo=postgresql&logoColor=white)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

Hearthy is a retrieval-augmented generation (RAG) CLI in TypeScript. Point it at a folder of notes or
docs and ask questions in plain language. It finds the relevant passages, has a local model answer
from those passages only, and cites the file each claim came from. When the answer isn't in your
documents, it says so instead of guessing.

```text
$ hearthy ask "Who do I page if production is down at night?"

According to [1], if production is down between 19:00 and 08:00, page the on-call engineer
through the Pager app. If they don't acknowledge within 15 minutes, the page escalates to the
Head of Engineering, Mira Petrova.

Sources:
  [1] to-ingest/emberlight-handbook.md (chunk 3)

Also retrieved:
  [2] to-ingest/emberlight-handbook.md (chunk 1)
  [3] to-ingest/kettle-k2-manual.md (chunk 2)
  ...
```

Real output from `llama3.1:8b` on an RTX 3070, using the [example documents](to-ingest).

## At a glance

|             |                                                                                    |
| ----------- | ---------------------------------------------------------------------------------- |
| **Stack**   | TypeScript (strict), Node 24, Postgres + pgvector, Ollama, Vitest, GitHub Actions  |
| **Models**  | `llama3.1:8b` for answers, `nomic-embed-text` for embeddings, both on one 8 GB GPU |
| **Quality** | 100% retrieval hit rate, 90% of answers pass, 100% faithful ([results](#results))  |
| **Tests**   | Unit tests, plus integration tests against a real pgvector database in CI          |
| **Search**  | Hybrid: pgvector + BM25 written in SQL, fused with weighted RRF; MRR 0.87 → 0.96   |

## Engineering highlights

- **Hybrid search, chosen by measurement.** Vector search finds paraphrases and keyword search finds
  exact codes and names. Keyword search is BM25 written in SQL on Postgres full-text search, and
  the two lists are merged with weighted Reciprocal Rank Fusion. The default was picked by an eval
  comparison, not by intuition. → [Hybrid search](#hybrid-search)
- **Measured, not guessed.** A built-in eval harness (`hearthy eval`) runs 28 questions with known
  answers through the real pipeline. It scores **retrieval** (hit rate, MRR) and **answers** (facts
  present, evidence cited, refusal when the answer is missing) separately, so every failure points
  to the stage that caused it. → [src/eval/](src/eval)
- **Grounded answers.** The model answers only from numbered passages and cites them as `[n]`.
  Citations are parsed and checked, and the sources are always printed. → [src/rag/prompt.ts](src/rag/prompt.ts)
- **Incremental, transactional ingest.** Files are hashed with SHA-256, so unchanged files are skipped.
  Changed files are re-chunked and re-embedded in a single transaction, and deleted files are
  removed. → [src/ingest/](src/ingest)
- **One store for vectors and text.** Chunks, embeddings (HNSW index) and a full-text index (GIN)
  live in one Postgres table, queried with plain SQL. Keyword search needs no second service.
  → [src/rag/retrieve.ts](src/rag/retrieve.ts)
- **Safe schema evolution.** `hearthy init` upgrades existing databases in place and keeps their
  documents. Each database records its embedding model and refuses to mix in vectors from another
  one. → [src/db/migrate.ts](src/db/migrate.ts)
- **Tested against the real database.** Integration tests run ingest and retrieval against real
  pgvector, with a deterministic fake embedder standing in for the model, on every push.
  → [test/pipeline.test.ts](test/pipeline.test.ts)
- **Fits consumer hardware.** The defaults keep the chat model, the embedding model and an 8K context
  window on one 8 GB GPU at the same time. See [Hardware](#hardware).

## How it works

```mermaid
flowchart LR
  subgraph Ingest["hearthy ingest ./docs"]
    F[".md / .txt files"] --> H{"changed?<br/>(SHA-256)"}
    H -- yes --> C["chunker<br/>heading-aware, ~1000 chars"]
    C --> E1["nomic-embed-text<br/>(Ollama, GPU)"]
    E1 --> DB[("Postgres + pgvector<br/>HNSW index (vectors)<br/>GIN index (full text)")]
  end

  subgraph Ask["hearthy ask &quot;...&quot;"]
    Q["question"] --> E2["nomic-embed-text"]
    E2 --> R["cosine search<br/>(HNSW)"]
    Q --> K["BM25 keyword search<br/>(GIN)"]
    DB --> R
    DB --> K
    R --> F2["weighted RRF<br/>top-k"]
    K --> F2
    F2 --> P["prompt: rules +<br/>numbered passages"]
    P --> L["llama3.1:8b<br/>(Ollama, GPU)"]
    L --> A["streamed answer<br/>with [n] citations"]
  end
```

1. **Ingest:** files are split into chunks that never cross a markdown heading, so each chunk stays
   about one topic. Chunks are embedded in batches and stored together with a full-text index that
   Postgres maintains itself.
2. **Retrieve:** two searches run in parallel. pgvector returns the chunks closest in meaning
   (cosine similarity), and BM25 full-text search returns the chunks sharing the question's rarest
   words. Reciprocal Rank Fusion merges the two ranked lists into the top k.
3. **Generate:** the chunks go to the chat model as numbered passages, with instructions to answer
   only from them, cite them, and say so when the answer isn't there. The answer streams to the
   terminal.

## Evaluation

"It looks right" is not a measurement. `hearthy eval` runs a dataset of questions with known answers
through the real pipeline and scores two stages separately:

- **Retrieval:** did the passages that hold the answer come back, and how high? Reported as hit rate
  and MRR (mean reciprocal rank).
- **Answers:** does the answer contain the expected facts, avoid forbidden ones, and cite a passage
  that really holds the evidence? For questions the documents can't answer, the model has to refuse.

When a case fails, the output names the stage: a **retrieval miss** (the answer was never found)
or **generation** (it was found, then fumbled). That tells you whether to tune chunking and
retrieval, or the prompt and model.

The bundled dataset has 28 cases in seven categories: `lookup`, `paraphrase`, `multi-part`,
`cross-section`, `false-premise`, `unanswerable` and `exact-term` (codes, names, amounts). Each run saves a JSON report to
`evals/results/`, so you can compare models, chunk sizes and prompt changes over time.

### Results

`llama3.1:8b` + `nomic-embed-text`, top-5, one run per case, measured on 27 Nov 2026 with vector
search on the first 20 cases. For retrieval with hybrid search on all 28 cases, see
[Hybrid search](#hybrid-search). Answers haven't been re-measured with hybrid search yet.

| Metric               | Result |
| -------------------- | ------ |
| Retrieval hit rate   | 100%   |
| MRR                  | 0.96   |
| Answers passing      | 90%    |
| Faithful (LLM judge) | 100%   |

The judge is the same size as the model it grades, so treat faithfulness as a second opinion, not
ground truth.

```bash
hearthy eval                    # run the bundled dataset (evals/examples.json)
hearthy eval --retrieval-only   # fast: needs only the embedding model
hearthy eval --repeat 3         # generate each answer 3 times to measure consistency
hearthy eval --judge            # also grade faithfulness with an LLM judge
hearthy eval --filter lookup    # only cases whose id or category matches
```

<details>
<summary><b>Writing your own eval cases</b></summary>

```json
{
  "id": "kettle-e4",
  "category": "lookup",
  "question": "What does error E4 mean on the kettle?",
  "expect": "answer",
  "evidence": ["Dry-boil protection triggered"],
  "mustInclude": [["empty", "dry", "no water"]]
}
```

`evidence` is a verbatim snippet that retrieval has to surface. Every group in `mustInclude` must
match, and a group matches if any of its alternatives appears in the answer. Use
`"expect": "refuse"` for questions the documents don't answer.

</details>

## Hybrid search

Embeddings capture meaning, so they handle paraphrases well ("no water in the kettle" finds "dry-boil
protection"). They are weak on **exact tokens**: error codes, article and case numbers, IDs, names.
Keyword search is the opposite. Hybrid search runs both and merges the results. It is the default.

**How it's built:**

- **Keyword index:** a generated `tsvector` column with a GIN index. Postgres keeps it in step with
  the text, so the ingest code didn't change, and existing databases are upgraded by `hearthy init`.
- **BM25 in SQL:** Postgres's built-in `ts_rank` has no IDF, so a common word ("error", in 27 of 148
  chunks) counted as much as a rare one ("e5", in 1). Hearthy ranks keyword matches with BM25
  instead:
  - IDF from per-word document counts, looked up through the GIN index;
  - term-frequency saturation (`k1 = 1.2`);
  - length normalisation (`b = 0.75`).

  There's no extra table to keep in sync. → [src/rag/retrieve.ts](src/rag/retrieve.ts)

- **Weighted Reciprocal Rank Fusion:** cosine similarity and BM25 are on different scales, so their
  scores can't be added. RRF uses only ranks, `score = Σ weight / (60 + rank)`, so a chunk that both
  lists rank well comes first.
- **One retrieval path:** `ask` and `eval` share one function, so the eval measures exactly what
  users get. `--mode vector|keyword|hybrid` switches the retriever.
  - `ask -c` shows why each passage was picked: `rrf 0.0487 · vector #3 · keyword #1`.
  - Keyword mode needs no model call at all.

### How the default was chosen

Retrieval-only eval, 24 answerable cases, top-5, 148 chunks. Numbers are hit rate and MRR, overall
and for the 8 `exact-term` cases.

| Mode                                         | Overall           | `exact-term`    |
| -------------------------------------------- | ----------------- | --------------- |
| Vector                                       | 22/24 · 0.868     | 6/8 · 0.688     |
| Keyword, `ts_rank`                           | 23/24 · 0.837     | 8/8 · 0.917     |
| Keyword, BM25                                | 24/24 · 0.938     | 8/8 · **1.000** |
| Hybrid, BM25, keyword weight 1               | 24/24 · 0.938     | 8/8 · 0.875     |
| **Hybrid, BM25, keyword weight 2** (default) | **24/24 · 0.958** | 8/8 · 0.938     |

1. **The first comparison was unfair.** The original 20 cases had no exact-term questions, and on
   them vector search won (MRR 0.96 vs 0.91 for hybrid). Adding 8 short exact-term queries (`E5?`,
   `Pager app`, `600 EUR`) showed what vector search misses: two of them weren't in its top 5 at all.
2. **BM25 fixed keyword ranking:** keyword MRR rose from 0.84 to 0.94.
3. **Weight sweep:** keyword weights of 0.25, 0.5, 0.75, 1, 1.5, 2 and 3. Below 1, hybrid scored
   worse; it peaked at 2, and 3 scored the same. So the default is 2.
4. **The decision rule was fixed before the numbers came in.** Hybrid becomes the default only if
   it matches vector on hit rate and MRR, and beats it on `exact-term`. It does all three.

**Caveats:**

- The weight was chosen on the same 28 cases it is measured on, and 28 cases is a small set.
- One case got worse: the paraphrase `no-water` moved from rank 1 to rank 2. Four improved.
- Keyword search alone does best on `exact-term`, so a query-type router could beat a fixed
  weight.

**Try it:** `hearthy ask -c "What does E5 mean?"`, then add `--mode vector` to compare.

## PDFs and structured extraction

`hearthy ingest` reads PDFs, and `hearthy extract` turns one document into typed JSON:

```text
$ hearthy extract samples/service-agreement.pdf --schema contract
{
  "parties": [{ "name": "Brightmoor Analytics Ltd.", "role": "Client" }, …],
  "effectiveDate": "2025-04-01",
  "initialTermMonths": 24,
  "terminationNoticeDays": 90,
  "governingLaw": "England and Wales",
  "evidence": [
    { "field": "terminationNoticeDays",
      "quote": "Either party may terminate this Agreement for convenience by giving at least ninety (90) days' written notice …" },
    …
  ]
}
contract · 1 attempt · 5.3s
  ? no evidence given for: title, parties, autoRenews
```

**PDF ingest.** [unpdf](https://github.com/unjs/unpdf) (pdf.js) extracts the text page by page.
Clean-up joins words hyphenated across lines and expands ligatures. Each chunk starts with
`[page N]`, so answers can cite the page. Change detection hashes the raw bytes, so an unchanged PDF
is skipped before any extraction. A scanned or unreadable PDF is skipped with a reason, and the
rest of the folder still ingests.

**Extraction.** One Zod schema per document type ([src/extract/schemas.ts](src/extract/schemas.ts))
does three jobs:

1. `z.toJSONSchema()` goes to Ollama's `format`, which constrains decoding, so the reply is always
   well-formed JSON of the right shape.
2. `safeParse` then checks what a grammar can't, such as real calendar dates and integers. On
   failure, the Zod error is sent back to the model for one retry.
3. `z.infer` gives the TypeScript type.

Fields are `nullable`, not optional, so the model has to say "not stated" instead of skipping a key.

**Evidence check.** The schema asks for a verbatim quote per field, and each quote is looked up in
the document, with case and whitespace ignored. In testing, this caught a paraphrased quote that
was presented as verbatim. Fields with a value but no quote are listed too. The check proves a
quote _exists_, not that it _supports_ the value: an earlier run cited the renewal clause for the
24-month term.

**What the first runs taught.** Every value was right from the start. The quotes were not.
llama3.1:8b ended a JSON string at the first `"` it copied, which turned
`(the "Agreement") is made on 3 March 2025` into `(the `. Asking in the prompt didn't help.
Replacing double quotes in the input with single ones did, so that step is done in code instead of
by the model.

**Not handled yet:** OCR for scanned PDFs, repeated headers and footers (`Page 3 of 3` ends up in
chunks), multi-column layouts, and documents longer than `NUM_CTX` (`extract` refuses them instead
of reading them only in part).

## Lessons from measuring it

- **A data bug that hid in the metrics.** While comparing retrievers, every result showed up twice.
  On Windows, the drive letter's case (`d:/` or `D:/`) depends on which terminal starts the process,
  and documents were keyed by their exact path, so each file had been ingested twice. Every top-5 held
  only about 3 unique passages. The fix normalises the key, and `hearthy init` merges existing
  duplicates. Re-measured afterwards: MRR 0.95 → 0.96, faithfulness 95% → 100%.
- **Fix the measurement before tuning the system.** On a dataset without exact-term questions,
  hybrid search looked worse than vector search. With them, it was clearly better. See
  [How the default was chosen](#how-the-default-was-chosen).
- **Retrieval sets the ceiling.** With vector search, the answer to `E5?` was not in the top 5 at
  all, so no prompt or model could have answered it. This is why retrieval is scored separately.
- **Known gaps:**
  - A correct answer sometimes cites the wrong passage.
  - Answers haven't been re-measured with hybrid search yet.
  - The full-text configuration is English-only.
  - PDFs need a text layer (no OCR), and DOCX is not supported yet.

## Quickstart

Prerequisites: Node.js 24+, Docker Desktop, and [Ollama](https://ollama.com/download).

```bash
# 1. Models
ollama pull llama3.1:8b
ollama pull nomic-embed-text

# 2. Install and link the `hearthy` command
npm install && npm run build && npm link

# 3. Config and Postgres (published on port 5433, so it won't clash with a local 5432)
cp .env.example .env
npm run db:up

# 4. Schema and health check
hearthy init
hearthy status

# 5. Ingest the examples and ask
hearthy ingest ./to-ingest
hearthy ask "What does error E4 mean on the kettle?"
```

The example documents describe a made-up kettle and company, so the model can only answer correctly
by retrieving them. Then point Hearthy at your own folders. Without `npm link`, run
`node dist/cli.js <command>` instead.

## Commands

| Command                     | What it does                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `hearthy init`              | Creates the schema, or upgrades an older one in place. Safe to re-run.                                                   |
| `hearthy ingest <path>`     | Adds a file or folder of `.md`/`.txt`/`.pdf` files. Skips `node_modules`, `.git`, etc.                                   |
| `hearthy extract <file>`    | Extracts JSON with a schema (`-s contract` or `-s invoice`), `-o` saves it. See [PDFs](#pdfs-and-structured-extraction). |
| `hearthy ask <question>`    | Answers from your documents. `-k <n>` sets how many passages to retrieve.                                                |
| `hearthy ask -c <question>` | Also prints the retrieved passages and their similarity scores (for debugging).                                          |
| `hearthy ask -m <mode> ...` | Retrieval mode: `hybrid` (default), `vector` or `keyword`. `eval` takes `-m` too.                                        |
| `hearthy eval [dataset]`    | Scores retrieval and answers against questions with known answers. See [Evaluation](#evaluation).                        |
| `hearthy status`            | Checks Postgres, the schema, Ollama and the models, and tells you how to fix them.                                       |
| `hearthy reset --yes`       | Deletes all ingested documents and the schema.                                                                           |

<details>
<summary><b>Configuration</b></summary>

All settings are optional and read from `.env` (see [.env.example](.env.example)).

| Variable         | Default                                             | Notes                                               |
| ---------------- | --------------------------------------------------- | --------------------------------------------------- |
| `DATABASE_URL`   | `postgres://hearthy:hearthy@localhost:5433/hearthy` | Matches `docker-compose.yml`                        |
| `OLLAMA_URL`     | `http://127.0.0.1:11434`                            |                                                     |
| `CHAT_MODEL`     | `llama3.1:8b`                                       | See [Hardware](#hardware)                           |
| `EMBED_MODEL`    | `nomic-embed-text`                                  | Changing it requires `reset` and re-ingest          |
| `EMBED_DIM`      | `768`                                               | Must match the embedding model                      |
| `NUM_CTX`        | `8192`                                              | Chat context window in tokens                       |
| `TOP_K`          | `5`                                                 | Passages per question                               |
| `RETRIEVAL_MODE` | `hybrid`                                            | `hybrid`, `vector` or `keyword`; `--mode` overrides |
| `KEYWORD_WEIGHT` | `2`                                                 | Keyword list's weight in hybrid fusion              |
| `CHUNK_SIZE`     | `1000`                                              | Max characters per chunk                            |
| `CHUNK_OVERLAP`  | `150`                                               | Characters repeated between neighbouring chunks     |

</details>

## Hardware

Developed on an **Intel i7-4770 with an RTX 3070 (8 GB VRAM)**. `ollama ps` shows `llama3.1:8b` at
5.8 GB (with the 8K context) and `nomic-embed-text` at 0.3 GB, both 100% on the GPU. The CPU only
reads files and talks HTTP, so it isn't the bottleneck.

| VRAM     | Suggested `CHAT_MODEL`                | Download size |
| -------- | ------------------------------------- | ------------- |
| 4–6 GB   | `llama3.2:3b`                         | ~2 GB         |
| 8 GB     | `llama3.1:8b` (default), `qwen2.5:7b` | ~5 GB         |
| 12 GB+   | `qwen2.5:14b`                         | ~9 GB         |
| CPU only | `llama3.2:3b` (works, but slowly)     | ~2 GB         |

<details>
<summary><b>More design notes</b></summary>

- **Chunking:** inside a section, text is split by paragraph, then line, then sentence, then word,
  only as far as needed to fit the size limit. `#` comments inside code fences are not mistaken for
  headings.
- **Embedding prefixes:** `nomic-embed-text` was trained with `search_document:` and `search_query:`
  task prefixes and retrieves noticeably better with them. Hearthy adds them automatically.
- **Stable document keys:** documents are keyed by their absolute path with the Windows drive letter
  uppercased, so the same file is never stored twice.
- **Clear errors:** commands run against an outdated schema stop and ask you to run `hearthy init`,
  and `hearthy status` explains how to fix each failed check.

</details>

## Project structure

```text
src/
├─ cli.ts             commands and error handling
├─ config.ts          .env → typed, validated config
├─ status.ts          health checks for `hearthy status`
├─ db/                connection + schema migration
├─ ingest/            file discovery, PDF text extraction, chunking, ingest pipeline
├─ extract/           Zod schemas and schema-guided extraction for `extract`
├─ llm/ollama.ts      embeddings + streaming chat via Ollama
├─ rag/               retrieval (vector, keyword, RRF fusion), prompt building, `ask`
└─ eval/              dataset loading, scoring, LLM judge, `eval`
test/                 unit tests + pgvector integration tests
evals/                eval dataset (questions with known answers)
to-ingest/            sample documents to try it on
samples/              a sample contract PDF for `ingest` and `extract`
```

## Development

```bash
npm run dev -- ask "..."   # run from source with tsx, no build step
npm test                   # unit tests (+ integration tests when TEST_DATABASE_URL is set)
npm run lint
npm run typecheck
npm run format
```

Docker Compose creates the `hearthy_test` database. Uncomment `TEST_DATABASE_URL` in `.env` to run
the integration tests locally; CI runs them against a pgvector service container on every push.
On Windows, run the tests from PowerShell or cmd: under Git Bash, vitest fails to load the test files.
After pulling a new version, run `hearthy init` once to upgrade the schema.

## Roadmap

- [x] Ingest `.md` / `.txt` with change detection and cleanup of deleted files
- [x] Heading-aware recursive chunking
- [x] pgvector storage with an HNSW index
- [x] Streaming, cited answers via Ollama
- [x] `status` health checks with fix-it hints
- [x] CI with a real pgvector integration test
- [x] Evaluation harness (`hearthy eval`)
- [x] Full-text keyword index and Reciprocal Rank Fusion
- [x] Hybrid search in `ask` and `eval` (`--mode`)
- [x] BM25 keyword ranking, and the default mode chosen from an eval comparison
- [ ] Re-measure answers with hybrid search (`hearthy eval --judge`)
- [ ] Reranking retrieved passages
- [x] PDF loader with page-numbered chunks
- [x] Schema-guided extraction (`hearthy extract`) with an evidence check
- [ ] DOCX loader, OCR for scanned PDFs
- [ ] Follow-up questions (chat mode)
- [ ] `ingest --watch`
- [ ] Ollama in Docker Compose with a GPU profile
- [ ] Web UI

## License

[MIT](LICENSE)
