import { z } from 'zod';

/**
 * Every schema ends with `evidence`: a verbatim quote for each extracted field. Extraction checks
 * that each quote really occurs in the document, a cheap hallucination check that needs no second
 * model call.
 */
const evidence = z
  .array(
    z.object({
      field: z.string().describe('Name of the field this quote supports'),
      quote: z.string().describe('Words copied exactly from the document, at most one sentence'),
    }),
  )
  .describe('One verbatim quote for every field that is not null');

const isoDate = z.iso.date().describe('A date in YYYY-MM-DD form');

export const contractSchema = z.object({
  title: z.string().nullable().describe('The title of the agreement as written'),
  parties: z
    .array(
      z.object({
        name: z.string().describe('Full legal name of the party'),
        role: z.string().nullable().describe('Defined role, e.g. "Client" or "Provider"'),
      }),
    )
    .min(2)
    .describe('The parties that sign the agreement'),
  agreementDate: isoDate.nullable().describe('Date the agreement was made, YYYY-MM-DD'),
  effectiveDate: isoDate.nullable().describe('Date the agreement takes effect, YYYY-MM-DD'),
  initialTermMonths: z.number().int().positive().nullable().describe('Initial term in months'),
  autoRenews: z.boolean().nullable().describe('Whether the agreement renews automatically'),
  terminationNoticeDays: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe('Days of written notice needed to terminate for convenience'),
  paymentTermDays: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe('Days within which invoices must be paid'),
  governingLaw: z.string().nullable().describe('The law that governs the agreement'),
  evidence,
});

export const invoiceSchema = z.object({
  invoiceNumber: z.string().nullable(),
  issueDate: isoDate.nullable().describe('Date the invoice was issued, YYYY-MM-DD'),
  dueDate: isoDate.nullable().describe('Date payment is due, YYYY-MM-DD'),
  seller: z.string().nullable().describe('Name of the company issuing the invoice'),
  buyer: z.string().nullable().describe('Name of the company being billed'),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable()
    .describe('ISO 4217 currency code, e.g. EUR'),
  lineItems: z.array(
    z.object({
      description: z.string(),
      quantity: z.number().positive(),
      unitPrice: z.number().nonnegative(),
    }),
  ),
  total: z.number().nonnegative().nullable().describe('Total amount due, including tax'),
  evidence,
});

export const SCHEMAS = {
  contract: contractSchema,
  invoice: invoiceSchema,
} as const;

export type SchemaName = keyof typeof SCHEMAS;
export type Contract = z.infer<typeof contractSchema>;
export type Invoice = z.infer<typeof invoiceSchema>;

export function isSchemaName(value: string): value is SchemaName {
  return Object.hasOwn(SCHEMAS, value);
}
