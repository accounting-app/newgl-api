import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getTenantId } from "@/http/context";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

const kindParam = zod.object({ kind: zod.enum(["class", "location"]) });
const idParam = zod.object({ kind: zod.enum(["class", "location"]), itemId: zod.string().uuid() });
const itemSchema = zod.object({ id: zod.string().uuid(), name: zod.string(), active: zod.boolean(), createdAt: zod.string() });
const nameSchema = zod.string().trim().min(1).max(200).refine((value) => value.split(":").every((part) => part.trim().length > 0), { message: "Every part of the name needs text" });
const createSchema = zod.object({ name: nameSchema });
const updateSchema = zod.object({ name: nameSchema.optional(), active: zod.boolean().optional() });

type Row = { id: string; name: string; active: boolean; created_at: Date };
const serialize = (row: Row) => ({ id: row.id, name: row.name, active: row.active, createdAt: row.created_at.toISOString() });
const clean = (name: string) => name.split(":").map((part) => part.trim()).join(":");
const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

const err = (description: string) => ({ content: { "application/json": { schema: errorResponseSchema } }, description });
const listRoute = createRoute({ method: "get", path: "/api/tracking-lists/{kind}", request: { params: kindParam }, responses: { 200: { content: { "application/json": { schema: zod.array(itemSchema) } }, description: "Every class or location" } } });
const createItemRoute = createRoute({
  method: "post",
  path: "/api/tracking-lists/{kind}",
  request: { params: kindParam, body: { content: { "application/json": { schema: createSchema } }, required: true } },
  responses: { 200: { content: { "application/json": { schema: itemSchema } }, description: "The new item" }, 400: err("The parent does not exist"), 404: err("No active company"), 409: err("That name already exists") }
});
const updateRoute = createRoute({
  method: "patch",
  path: "/api/tracking-lists/{kind}/{itemId}",
  request: { params: idParam, body: { content: { "application/json": { schema: updateSchema } }, required: true } },
  responses: { 200: { content: { "application/json": { schema: itemSchema } }, description: "The updated item" }, 400: err("Invalid parent"), 404: err("Not found"), 409: err("That name is taken") }
});
const deleteRoute = createRoute({
  method: "delete",
  path: "/api/tracking-lists/{kind}/{itemId}",
  request: { params: idParam },
  responses: { 204: { description: "Deleted" }, 404: err("Not found"), 409: err("It still has sub-items") }
});

async function ledgerIdFor(tenantId: string, ledgerName: string): Promise<string | null> {
  const rows = await getSql()`select id from ledgers where tenant_id = ${tenantId} and name = ${ledgerName} limit 1`;
  return rows.length ? (rows[0] as { id: string }).id : null;
}

/** Classes and locations for the active company. Moving or renaming an item renames its sub-items too. */
export function trackingListRoutes(app: OpenAPIHono): void {
  app.openapi(listRoute, async (context) => {
    const { kind } = context.req.valid("param");
    const rows = await getSql()`
      select t.id, t.name, t.active, t.created_at from tracking_lists t join ledgers l on l.id = t.ledger_id
      where l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)} and t.kind = ${kind} order by lower(t.name)`;
    return context.json(rows.map((row: unknown) => serialize(row as Row)), 200);
  });

  app.openapi(createItemRoute, async (context) => {
    const sql = getSql();
    const { kind } = context.req.valid("param");
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json({ error: "No active company for this request" }, 404);
    const name = clean(context.req.valid("json").name);
    const parent = name.includes(":") ? name.slice(0, name.lastIndexOf(":")) : null;
    if (parent) {
      const found = await sql`select 1 from tracking_lists where ledger_id = ${ledgerId} and kind = ${kind} and name = ${parent} limit 1`;
      if (found.length === 0) return context.json({ error: `The parent '${parent}' does not exist` }, 400);
    }
    const existing = await sql`select 1 from tracking_lists where ledger_id = ${ledgerId} and kind = ${kind} and lower(name) = lower(${name}) limit 1`;
    if (existing.length) return context.json({ error: `'${name}' already exists` }, 409);
    const [row] = await sql`insert into tracking_lists (ledger_id, kind, name) values (${ledgerId}, ${kind}, ${name}) returning id, name, active, created_at`;
    return context.json(serialize(row as Row), 200);
  });

  app.openapi(updateRoute, async (context) => {
    const sql = getSql();
    const { kind, itemId } = context.req.valid("param");
    const body = context.req.valid("json");
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    const found = ledgerId ? await sql`select id, name from tracking_lists where id = ${itemId} and ledger_id = ${ledgerId} and kind = ${kind} limit 1` : [];
    if (!ledgerId || found.length === 0) return context.json({ error: `Not found: '${itemId}'` }, 404);
    const oldName = (found[0] as { name: string }).name;
    if (body.name !== undefined) {
      const name = clean(body.name);
      const taken = await sql`select 1 from tracking_lists where ledger_id = ${ledgerId} and kind = ${kind} and lower(name) = lower(${name}) and id <> ${itemId} limit 1`;
      if (taken.length) return context.json({ error: `'${name}' already exists` }, 409);
      const newParent = name.includes(":") ? name.slice(0, name.lastIndexOf(":")) : null;
      if (newParent) {
        if (newParent.toLowerCase() === oldName.toLowerCase() || newParent.toLowerCase().startsWith(`${oldName.toLowerCase()}:`)) return context.json({ error: "An item can't be placed under itself" }, 400);
        const parentRow = await sql`select 1 from tracking_lists where ledger_id = ${ledgerId} and kind = ${kind} and name = ${newParent} limit 1`;
        if (parentRow.length === 0) return context.json({ error: `The parent '${newParent}' does not exist` }, 400);
      }
      await sql`update tracking_lists set name = ${name} || substr(name, ${oldName.length + 1}) where ledger_id = ${ledgerId} and kind = ${kind} and (name = ${oldName} or name like ${escapeLike(oldName) + ":%"})`;
    }
    if (body.active !== undefined) await sql`update tracking_lists set active = ${body.active} where id = ${itemId}`;
    const [row] = await sql`select id, name, active, created_at from tracking_lists where id = ${itemId}`;
    return context.json(serialize(row as Row), 200);
  });

  app.openapi(deleteRoute, async (context) => {
    const sql = getSql();
    const { kind, itemId } = context.req.valid("param");
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    const found = ledgerId ? await sql`select name from tracking_lists where id = ${itemId} and ledger_id = ${ledgerId} and kind = ${kind} limit 1` : [];
    if (!ledgerId || found.length === 0) return context.json({ error: `Not found: '${itemId}'` }, 404);
    const name = (found[0] as { name: string }).name;
    const children = await sql`select 1 from tracking_lists where ledger_id = ${ledgerId} and kind = ${kind} and name like ${escapeLike(name) + ":%"} limit 1`;
    if (children.length) return context.json({ error: `'${name}' has sub-items. Move or delete them first.` }, 409);
    await sql`delete from tracking_lists where id = ${itemId}`;
    return context.body(null, 204);
  });
}
