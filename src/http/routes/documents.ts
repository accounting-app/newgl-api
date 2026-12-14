import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getTenantId } from "@/http/context";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";
import { documentLineSchema, totalsFromLines, type DocumentLine } from "@/http/document-lines";

const kindSchema = zod.enum(["PURCHASE_ORDER", "SALES_ORDER", "DELAYED_CHARGE", "DELAYED_CREDIT"]);
const statusSchema = zod.enum(["OPEN", "CLOSED"]);
/** A purchase order line may name an expense account instead of a product. */
const lineSchema = documentLineSchema.extend({ accountId: zod.string().uuid().optional() });
const linesSchema = zod.array(lineSchema).min(1).max(200);
const date = zod.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const documentSchema = zod.object({
  id: zod.string().uuid(),
  kind: kindSchema,
  contactId: zod.string().uuid(),
  docNumber: zod.string().optional(),
  docDate: zod.string(),
  dueDate: zod.string().optional(),
  lines: zod.array(lineSchema),
  taxRate: zod.number().optional(),
  taxAmount: zod.number(),
  amount: zod.number(),
  memo: zod.string().optional(),
  status: statusSchema,
  convertedId: zod.string().uuid().optional(),
  createdAt: zod.string()
});

const createInputSchema = zod.object({
  kind: kindSchema,
  contactId: zod.string().uuid(),
  docNumber: zod.string().trim().max(100).optional(),
  docDate: date,
  dueDate: date.optional(),
  lines: linesSchema,
  taxRate: zod.number().min(0).max(100).optional(),
  memo: zod.string().trim().max(1000).optional()
});

const updateInputSchema = createInputSchema.omit({ kind: true }).partial().extend({
  status: statusSchema.optional(),
  convertedId: zod.string().uuid().optional()
});

type Row = {
  id: string;
  kind: zod.infer<typeof kindSchema>;
  contact_id: string;
  doc_number: string | null;
  doc_date: Date;
  due_date: Date | null;
  lines: unknown;
  tax_rate: string | null;
  tax_amount: string;
  amount: string;
  memo: string | null;
  status: "OPEN" | "CLOSED";
  converted_id: string | null;
  created_at: Date;
};

const day = (value: Date) => value.toISOString().slice(0, 10);

function serialize(row: Row) {
  return {
    id: row.id,
    kind: row.kind,
    contactId: row.contact_id,
    docNumber: row.doc_number ?? undefined,
    docDate: day(row.doc_date),
    dueDate: row.due_date ? day(row.due_date) : undefined,
    lines: (typeof row.lines === "string" ? JSON.parse(row.lines) : row.lines) as DocumentLine[],
    taxRate: row.tax_rate == null ? undefined : Number(row.tax_rate),
    taxAmount: Number(row.tax_amount),
    amount: Number(row.amount),
    memo: row.memo ?? undefined,
    status: row.status,
    convertedId: row.converted_id ?? undefined,
    createdAt: row.created_at.toISOString()
  };
}

const notFound = { content: { "application/json": { schema: errorResponseSchema } }, description: "Not found for this company" };
const one = { content: { "application/json": { schema: documentSchema } }, description: "The document" };
const idParam = zod.object({ documentId: zod.string().uuid() });

const listRoute = createRoute({
  method: "get",
  path: "/api/documents",
  request: { query: zod.object({ kind: kindSchema }) },
  responses: { 200: { content: { "application/json": { schema: zod.array(documentSchema) } }, description: "The company's documents of one kind, newest first" } }
});
const createDocumentRoute = createRoute({
  method: "post",
  path: "/api/documents",
  request: { body: { content: { "application/json": { schema: createInputSchema } }, required: true } },
  responses: { 200: one, 404: notFound }
});
const updateRoute = createRoute({
  method: "patch",
  path: "/api/documents/{documentId}",
  request: { params: idParam, body: { content: { "application/json": { schema: updateInputSchema } }, required: true } },
  responses: { 200: one, 404: notFound }
});
const deleteRoute = createRoute({
  method: "delete",
  path: "/api/documents/{documentId}",
  request: { params: idParam },
  responses: { 204: { description: "Deleted" }, 404: notFound }
});

async function contactExists(ledgerId: string, kind: string, contactId: string): Promise<boolean> {
  const sql = getSql();
  const rows = kind === "PURCHASE_ORDER"
    ? await sql`select id from vendors where id = ${contactId} and ledger_id = ${ledgerId} limit 1`
    : await sql`select id from customers where id = ${contactId} and ledger_id = ${ledgerId} limit 1`;
  return rows.length > 0;
}

/** Purchase orders, sales orders, delayed charges and delayed credits. None of them posts to the ledger. */
export function documentRoutes(app: OpenAPIHono): void {
  app.openapi(listRoute, async (context) => {
    const { kind } = context.req.valid("query");
    const rows = await getSql()`
      select d.* from documents d
      join ledgers l on l.id = d.ledger_id
      where l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)} and d.kind = ${kind}
      order by d.doc_date desc, d.created_at desc
    `;
    return context.json(rows.map((row: unknown) => serialize(row as Row)), 200);
  });

  app.openapi(createDocumentRoute, async (context) => {
    const input = context.req.valid("json");
    const sql = getSql();
    const [ledger] = await sql`select id from ledgers where tenant_id = ${getTenantId(context)} and name = ${getLedgerName(context)} limit 1`;
    if (!ledger) return context.json({ error: "No active company for this request" }, 404);
    const ledgerId = (ledger as { id: string }).id;
    if (!(await contactExists(ledgerId, input.kind, input.contactId))) {
      return context.json({ error: input.kind === "PURCHASE_ORDER" ? "No such vendor for this company" : "No such customer for this company" }, 404);
    }
    const totals = totalsFromLines(input.lines, input.taxRate ?? null);
    const [row] = await sql`
      insert into documents (ledger_id, kind, contact_id, doc_number, doc_date, due_date, lines, tax_rate, tax_amount, amount, memo)
      values (${ledgerId}, ${input.kind}, ${input.contactId}, ${input.docNumber || null}, ${input.docDate}, ${input.dueDate ?? null},
              ${JSON.stringify(totals.lines)}::text::jsonb, ${totals.taxRate}, ${totals.taxAmount}, ${totals.amount}, ${input.memo || null})
      returning *
    `;
    return context.json(serialize(row as Row), 200);
  });

  app.openapi(updateRoute, async (context) => {
    const { documentId } = context.req.valid("param");
    const patch = context.req.valid("json");
    const sql = getSql();
    const [found] = await sql`
      select d.* from documents d join ledgers l on l.id = d.ledger_id
      where d.id = ${documentId} and l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)}
    `;
    if (!found) return context.json({ error: "No such document for this company" }, 404);
    const current = found as Row & { ledger_id: string };
    if (patch.contactId && !(await contactExists(current.ledger_id, current.kind, patch.contactId))) {
      return context.json({ error: "No such contact for this company" }, 404);
    }
    const lines = patch.lines ?? serialize(current).lines;
    const totals = totalsFromLines(lines, patch.taxRate ?? (current.tax_rate == null ? null : Number(current.tax_rate)));
    const [row] = await sql`
      update documents set
        contact_id = ${patch.contactId ?? current.contact_id},
        doc_number = ${patch.docNumber === undefined ? current.doc_number : patch.docNumber || null},
        doc_date = ${patch.docDate ?? day(current.doc_date)},
        due_date = ${patch.dueDate ?? (current.due_date ? day(current.due_date) : null)},
        lines = ${JSON.stringify(totals.lines)}::text::jsonb,
        tax_rate = ${totals.taxRate},
        tax_amount = ${totals.taxAmount},
        amount = ${totals.amount},
        memo = ${patch.memo === undefined ? current.memo : patch.memo || null},
        status = ${patch.status ?? current.status},
        converted_id = ${patch.status === "OPEN" ? null : patch.convertedId ?? current.converted_id}
      where id = ${documentId}
      returning *
    `;
    return context.json(serialize(row as Row), 200);
  });

  app.openapi(deleteRoute, async (context) => {
    const { documentId } = context.req.valid("param");
    const removed = await getSql()`
      delete from documents d using ledgers l
      where d.id = ${documentId} and l.id = d.ledger_id and l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)}
      returning d.id
    `;
    if (removed.length === 0) return context.json({ error: "No such document for this company" }, 404);
    return context.body(null, 204);
  });
}
