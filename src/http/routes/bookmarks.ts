import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";

import { getLedgerName, getTenantId, getUserId } from "@/http/context";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

/** An address inside the app: one leading slash, no scheme, no "//host", no backslashes or control characters. */
export const isAppPath = (value: string) => /^\/(?!\/)[^\\\u0000-\u001f\u007f]*$/.test(value);

const labelSchema = zod.string().trim().min(1).max(80);
const pathSchema = zod.string().max(2000).refine(isAppPath, { message: "A bookmark must be a page of this app, starting with /" });
const bookmarkSchema = zod.object({ id: zod.string().uuid(), label: zod.string(), path: zod.string() });
const listSchema = zod.array(bookmarkSchema);
const newSchema = zod.object({ label: labelSchema, path: pathSchema });
const updateSchema = zod.object({ label: labelSchema.optional(), path: pathSchema.optional() });
const replaceSchema = zod.object({ items: zod.array(newSchema).max(200) });
const prefsSchema = zod.object({
  showLabels: zod.boolean(),
  apps: zod.array(zod.object({ id: zod.string().min(1).max(60), visible: zod.boolean() })).max(40)
});
const idParam = zod.object({ bookmarkId: zod.string().uuid() });

const json = <T extends zod.ZodTypeAny>(schema: T) => ({ content: { "application/json": { schema } } });
const ok = <T extends zod.ZodTypeAny>(schema: T, description: string) => ({ ...json(schema), description });
const err = (description: string) => ({ ...json(errorResponseSchema), description });
const body = <T extends zod.ZodTypeAny>(schema: T) => ({ ...json(schema), required: true });

const listRoute = createRoute({ method: "get", path: "/api/bookmarks", responses: { 200: ok(listSchema, "My bookmarks for this company, in order"), 404: err("No active company") } });
const addRoute = createRoute({ method: "post", path: "/api/bookmarks", request: { body: body(newSchema) }, responses: { 200: ok(bookmarkSchema, "The new bookmark"), 404: err("No active company"), 409: err("That page is already bookmarked") } });
const replaceRoute = createRoute({ method: "put", path: "/api/bookmarks", request: { body: body(replaceSchema) }, responses: { 200: ok(listSchema, "The whole list, replaced"), 400: err("The same page is listed twice"), 404: err("No active company") } });
const updateRoute = createRoute({ method: "patch", path: "/api/bookmarks/{bookmarkId}", request: { params: idParam, body: body(updateSchema) }, responses: { 200: ok(bookmarkSchema, "The updated bookmark"), 404: err("Not found"), 409: err("That page is already bookmarked") } });
const deleteRoute = createRoute({ method: "delete", path: "/api/bookmarks/{bookmarkId}", request: { params: idParam }, responses: { 204: { description: "Deleted" }, 404: err("Not found") } });
const getPrefsRoute = createRoute({ method: "get", path: "/api/nav-preferences", responses: { 200: ok(prefsSchema, "Left navigation choices"), 404: err("No active company") } });
const putPrefsRoute = createRoute({ method: "put", path: "/api/nav-preferences", request: { body: body(prefsSchema) }, responses: { 200: ok(prefsSchema, "Saved"), 404: err("No active company") } });

async function ledgerIdFor(context: Context): Promise<string | null> {
  const rows = await getSql()`select id from ledgers where tenant_id = ${getTenantId(context)} and name = ${getLedgerName(context)} limit 1`;
  return rows.length ? (rows[0] as { id: string }).id : null;
}

const noCompany = { error: "No active company for this request" };

/** Each person's own bookmarks and left-navigation choices, separate for each company. */
export function bookmarkRoutes(app: OpenAPIHono): void {
  const list = async (ledgerId: string, userId: string) =>
    (await getSql()`select id, label, path from bookmarks where ledger_id = ${ledgerId} and user_id = ${userId} order by position, created_at`) as unknown as { id: string; label: string; path: string }[];

  app.openapi(listRoute, async (context) => {
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return context.json(noCompany, 404);
    return context.json([...(await list(ledgerId, getUserId(context)))], 200);
  });

  app.openapi(addRoute, async (context) => {
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return context.json(noCompany, 404);
    const userId = getUserId(context);
    const { label, path } = context.req.valid("json");
    const rows = await getSql()`
      insert into bookmarks (ledger_id, user_id, label, path, position)
      values (${ledgerId}, ${userId}, ${label}, ${path}, (select coalesce(max(position), -1) + 1 from bookmarks where ledger_id = ${ledgerId} and user_id = ${userId}))
      on conflict (ledger_id, user_id, path) do nothing
      returning id, label, path`;
    if (rows.length === 0) return context.json({ error: "That page is already bookmarked" }, 409);
    return context.json(rows[0] as { id: string; label: string; path: string }, 200);
  });

  app.openapi(replaceRoute, async (context) => {
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return context.json(noCompany, 404);
    const userId = getUserId(context);
    const { items } = context.req.valid("json");
    if (new Set(items.map((item) => item.path)).size !== items.length) return context.json({ error: "The same page is listed twice" }, 400);
    await getSql().begin(async (tx) => {
      await tx`delete from bookmarks where ledger_id = ${ledgerId} and user_id = ${userId}`;
      for (const [position, item] of items.entries()) {
        await tx`insert into bookmarks (ledger_id, user_id, label, path, position) values (${ledgerId}, ${userId}, ${item.label}, ${item.path}, ${position})`;
      }
    });
    return context.json([...(await list(ledgerId, userId))], 200);
  });

  app.openapi(updateRoute, async (context) => {
    const sql = getSql();
    const ledgerId = await ledgerIdFor(context);
    const userId = getUserId(context);
    const { bookmarkId } = context.req.valid("param");
    const found = ledgerId ? await sql`select id, label, path from bookmarks where id = ${bookmarkId} and ledger_id = ${ledgerId} and user_id = ${userId}` : [];
    if (!ledgerId || found.length === 0) return context.json({ error: "Bookmark not found" }, 404);
    const current = found[0] as { label: string; path: string };
    const changes = context.req.valid("json");
    const path = changes.path ?? current.path;
    const taken = await sql`select 1 from bookmarks where ledger_id = ${ledgerId} and user_id = ${userId} and path = ${path} and id <> ${bookmarkId}`;
    if (taken.length) return context.json({ error: "That page is already bookmarked" }, 409);
    const [row] = await sql`update bookmarks set label = ${changes.label ?? current.label}, path = ${path} where id = ${bookmarkId} returning id, label, path`;
    return context.json(row as { id: string; label: string; path: string }, 200);
  });

  app.openapi(deleteRoute, async (context) => {
    const ledgerId = await ledgerIdFor(context);
    const { bookmarkId } = context.req.valid("param");
    const rows = ledgerId ? await getSql()`delete from bookmarks where id = ${bookmarkId} and ledger_id = ${ledgerId} and user_id = ${getUserId(context)} returning id` : [];
    if (rows.length === 0) return context.json({ error: "Bookmark not found" }, 404);
    return context.body(null, 204);
  });

  app.openapi(getPrefsRoute, async (context) => {
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return context.json(noCompany, 404);
    const rows = await getSql()`select show_labels, apps from nav_preferences where ledger_id = ${ledgerId} and user_id = ${getUserId(context)}`;
    const row = rows[0] as { show_labels: boolean; apps: { id: string; visible: boolean }[] } | undefined;
    const apps = typeof row?.apps === "string" ? (JSON.parse(row.apps) as { id: string; visible: boolean }[]) : row?.apps;
    return context.json({ showLabels: row?.show_labels ?? true, apps: apps ?? [] }, 200);
  });

  app.openapi(putPrefsRoute, async (context) => {
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return context.json(noCompany, 404);
    const sql = getSql();
    const prefs = context.req.valid("json");
    await sql`
      insert into nav_preferences (ledger_id, user_id, show_labels, apps)
      values (${ledgerId}, ${getUserId(context)}, ${prefs.showLabels}, ${JSON.stringify(prefs.apps)}::jsonb)
      on conflict (ledger_id, user_id) do update set show_labels = excluded.show_labels, apps = excluded.apps, updated_at = now()`;
    return context.json(prefs, 200);
  });
}
