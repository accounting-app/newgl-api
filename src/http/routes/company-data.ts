import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";

import { getLedgerName, getTenantId } from "@/http/context";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

const MAX_BYTES = 2_000_000;
const keyParam = zod.object({ key: zod.string().regex(/^[a-z][a-z0-9-]{0,60}$/) });
const documentSchema = zod.object({ value: zod.any() });

const getRoute = createRoute({
  method: "get",
  path: "/api/company-data/{key}",
  request: { params: keyParam },
  responses: { 200: { content: { "application/json": { schema: documentSchema } }, description: "The stored value, or null when nothing was saved" } }
});

const putRoute = createRoute({
  method: "put",
  path: "/api/company-data/{key}",
  request: { params: keyParam, body: { content: { "application/json": { schema: documentSchema } }, required: true } },
  responses: {
    204: { description: "Saved" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No active company" },
    413: { content: { "application/json": { schema: errorResponseSchema } }, description: "Too large" }
  }
});

async function ledgerId(context: Context): Promise<string | undefined> {
  const rows = (await getSql()`select id from ledgers where tenant_id = ${getTenantId(context)} and name = ${getLedgerName(context)} limit 1`) as { id: string }[];
  return rows[0]?.id;
}

export function companyDataRoutes(app: OpenAPIHono): void {
  app.openapi(getRoute, async (context) => {
    const { key } = context.req.valid("param");
    const ledger = await ledgerId(context);
    const rows = ledger ? ((await getSql()`select value::text as value from company_data where ledger_id = ${ledger} and key = ${key}`) as { value: string }[]) : [];
    return context.json({ value: rows[0] ? JSON.parse(rows[0].value) : null }, 200);
  });

  app.openapi(putRoute, async (context) => {
    const { key } = context.req.valid("param");
    const text = JSON.stringify(context.req.valid("json").value ?? null);
    if (text.length > MAX_BYTES) return context.json({ error: "That is too much to save." }, 413);
    const ledger = await ledgerId(context);
    if (!ledger) return context.json({ error: "No active company for this request" }, 404);
    // Passed as text and cast in Postgres, so arrays and plain numbers are stored as they are.
    await getSql()`insert into company_data (ledger_id, key, value) values (${ledger}, ${key}, (${text}::text)::jsonb)
      on conflict (ledger_id, key) do update set value = excluded.value, updated_at = now()`;
    return context.body(null, 204);
  });
}
