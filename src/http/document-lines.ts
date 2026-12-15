import { z as zod } from "@hono/zod-openapi";

// Lines and sales tax shared by invoices and estimates.

export const documentLineSchema = zod.object({
  productServiceId: zod.string().uuid().optional(),
  description: zod.string().trim().max(1000).optional(),
  qty: zod.number().positive().optional(),
  rate: zod.number().min(0).optional(),
  amount: zod.number().positive(),
  /** Whether the document's tax rate applies to this line. */
  taxable: zod.boolean().optional(),
  /** QuickBooks' optional Service date column. */
  serviceDate: zod.string().max(10).optional()
});

export type DocumentLine = zod.infer<typeof documentLineSchema>;

/** The request fields a document with lines accepts. */
export const lineInputFields = {
  lines: zod.array(documentLineSchema).min(1).max(200).optional(),
  taxRate: zod.number().min(0).max(100).optional()
};

/** The response fields. */
export const lineOutputFields = {
  lines: zod.array(documentLineSchema).optional(),
  taxRate: zod.number().optional(),
  taxAmount: zod.number()
};

export type Totals = { lines: DocumentLine[] | null; taxRate: number | null; taxAmount: number; amount: number };

const cents = (value: number) => Math.round(value * 100);

/** Tax is charged on the taxable lines; the total is every line plus the tax. */
export function totalsFromLines(lines: DocumentLine[], taxRate: number | null): Totals {
  const subtotal = lines.reduce((sum, line) => sum + cents(line.amount), 0);
  const taxable = lines.reduce((sum, line) => sum + (line.taxable ? cents(line.amount) : 0), 0);
  const tax = taxRate ? Math.round((taxable * taxRate) / 100) : 0;
  return { lines, taxRate: taxRate || null, taxAmount: tax / 100, amount: (subtotal + tax) / 100 };
}

/** Reads the three database columns back into response fields. */
export function lineColumns(row: { lines: unknown; tax_rate: string | null; tax_amount: string | null }) {
  const lines = typeof row.lines === "string" ? JSON.parse(row.lines) : row.lines;
  return {
    lines: (lines as DocumentLine[] | null) ?? undefined,
    taxRate: row.tax_rate == null ? undefined : Number(row.tax_rate),
    taxAmount: Number(row.tax_amount ?? 0)
  };
}
