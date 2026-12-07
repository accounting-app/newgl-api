import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getTenantId, getUserEmail } from "@/http/context";
import { cleanupEntrySchema, createCleanupEntryInputSchema, errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

type Row = { id: string; job: "Edit mode" | "Cleanup session"; approved_by: string; description: string; created_at: Date | string };

const serialize = (row: Row) => ({
  id: row.id,
  at: new Date(row.created_at).toISOString(),
  job: row.job,
  approvedBy: row.approved_by,
  description: row.description
});

const listRoute = createRoute({
  method: "get",
  path: "/api/chart-cleanup-log",
  request: { query: zod.object({ days: zod.coerce.number().int().min(1).max(3650).optional() }) },
  responses: { 200: { content: { "application/json": { schema: zod.array(cleanupEntrySchema) } }, description: "Chart of accounts cleanup history of the active company, newest first (last `days` days when given)" } }
});

const createEntryRoute = createRoute({
  method: "post",
  path: "/api/chart-cleanup-log",
  request: { body: { content: { "application/json": { schema: createCleanupEntryInputSchema } }, required: true } },
  responses: {
    201: { content: { "application/json": { schema: cleanupEntrySchema } }, description: "The new history entry" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No active company" }
  }
});

export function chartCleanupLogRoutes(app: OpenAPIHono): void {
  async function ledgerIdFor(tenantId: string, ledgerName: string): Promise<string | null> {
    const rows = await getSql()`select id from ledgers where tenant_id = ${tenantId} and name = ${ledgerName} limit 1`;
    return rows.length > 0 ? (rows[0] as { id: string }).id : null;
  }

  app.openapi(listRoute, async (context) => {
    const { days } = context.req.valid("query");
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json([], 200);
    const rows = await getSql().unsafe(
      `select id, job, approved_by, description, created_at from chart_cleanup_log
       where ledger_id = $1 and ($2::int is null or created_at >= now() - ($2::int * interval '1 day'))
       order by created_at desc limit 500`,
      [ledgerId, days ?? null]
    );
    return context.json(rows.map((row: unknown) => serialize(row as Row)), 200);
  });

  app.openapi(createEntryRoute, async (context) => {
    const input = context.req.valid("json");
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json({ error: "No active company for this request" }, 404);
    const approvedBy = getUserEmail(context) ?? "Unknown";
    const [row] = await getSql()`
      insert into chart_cleanup_log (ledger_id, job, approved_by, description)
      values (${ledgerId}, ${input.job}, ${approvedBy}, ${input.description})
      returning id, job, approved_by, description, created_at`;
    return context.json(serialize(row as unknown as Row), 201);
  });
}
