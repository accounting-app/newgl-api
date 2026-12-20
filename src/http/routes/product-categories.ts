import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getTenantId } from "@/http/context";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

const categoryIdParam = zod.object({ categoryId: zod.string().uuid() });
const categorySchema = zod.object({ id: zod.string().uuid(), name: zod.string(), createdAt: zod.string() });
// "Food" or "Food:Snacks": every part needs text, and no part is empty.
const nameSchema = zod.string().trim().min(1).max(200).refine((value) => value.split(":").every((part) => part.trim().length > 0), { message: "Every part of the category name needs text" });
const inputSchema = zod.object({ name: nameSchema });

type CategoryRow = { id: string; name: string; created_at: Date };
const serialize = (row: CategoryRow) => ({ id: row.id, name: row.name, createdAt: row.created_at.toISOString() });
const clean = (name: string) => name.split(":").map((part) => part.trim()).join(":");

const listRoute = createRoute({
  method: "get",
  path: "/api/product-categories",
  responses: { 200: { content: { "application/json": { schema: zod.array(categorySchema) } }, description: "Every product/service category for the active company" } }
});
const createCategoryRoute = createRoute({
  method: "post",
  path: "/api/product-categories",
  request: { body: { content: { "application/json": { schema: inputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: categorySchema } }, description: "The new category" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "The parent category does not exist" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No active company for this request" },
    409: { content: { "application/json": { schema: errorResponseSchema } }, description: "That category already exists" }
  }
});
const renameRoute = createRoute({
  method: "patch",
  path: "/api/product-categories/{categoryId}",
  request: { params: categoryIdParam, body: { content: { "application/json": { schema: inputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: categorySchema } }, description: "The renamed category" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "The parent category does not exist, or is the category itself" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such category" },
    409: { content: { "application/json": { schema: errorResponseSchema } }, description: "That name is taken" }
  }
});
const deleteCategoryRoute = createRoute({
  method: "delete",
  path: "/api/product-categories/{categoryId}",
  request: { params: categoryIdParam },
  responses: {
    204: { description: "Category deleted" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such category" },
    409: { content: { "application/json": { schema: errorResponseSchema } }, description: "A sub-category would collide with an existing category" }
  }
});

async function ledgerIdFor(tenantId: string, ledgerName: string): Promise<string | null> {
  const rows = await getSql()`select id from ledgers where tenant_id = ${tenantId} and name = ${ledgerName} limit 1`;
  return rows.length ? (rows[0] as { id: string }).id : null;
}

/** Product and service categories for the active company. Items keep the category's full name in `category`. */
export function productCategoryRoutes(app: OpenAPIHono): void {
  app.openapi(listRoute, async (context) => {
    const rows = await getSql()`
      select c.id, c.name, c.created_at from product_categories c join ledgers l on l.id = c.ledger_id
      where l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)} order by lower(c.name)
    `;
    return context.json(rows.map((row: unknown) => serialize(row as CategoryRow)), 200);
  });

  app.openapi(createCategoryRoute, async (context) => {
    const sql = getSql();
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json({ error: "No active company for this request" }, 404);
    const name = clean(context.req.valid("json").name);
    const parent = name.includes(":") ? name.slice(0, name.lastIndexOf(":")) : null;
    if (parent) {
      const found = await sql`select 1 from product_categories where ledger_id = ${ledgerId} and name = ${parent} limit 1`;
      if (found.length === 0) return context.json({ error: `The parent category '${parent}' does not exist` }, 400);
    }
    const existing = await sql`select 1 from product_categories where ledger_id = ${ledgerId} and lower(name) = lower(${name}) limit 1`;
    if (existing.length) return context.json({ error: `The category '${name}' already exists` }, 409);
    const [row] = await sql`insert into product_categories (ledger_id, name) values (${ledgerId}, ${name}) returning id, name, created_at`;
    return context.json(serialize(row as CategoryRow), 200);
  });

  app.openapi(renameRoute, async (context) => {
    const sql = getSql();
    const { categoryId } = context.req.valid("param");
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json({ error: `No category '${categoryId}'` }, 404);
    const found = await sql`select id, name from product_categories where id = ${categoryId} and ledger_id = ${ledgerId} limit 1`;
    if (found.length === 0) return context.json({ error: `No category '${categoryId}'` }, 404);
    const oldName = (found[0] as { name: string }).name;
    const name = clean(context.req.valid("json").name);
    const taken = await sql`select 1 from product_categories where ledger_id = ${ledgerId} and lower(name) = lower(${name}) and id <> ${categoryId} limit 1`;
    if (taken.length) return context.json({ error: `The category '${name}' already exists` }, 409);
    // A category can become a sub-category of another one, but not of itself or of one of its own sub-categories.
    const newParent = name.includes(":") ? name.slice(0, name.lastIndexOf(":")) : null;
    if (newParent) {
      if (newParent.toLowerCase() === oldName.toLowerCase() || newParent.toLowerCase().startsWith(`${oldName.toLowerCase()}:`)) return context.json({ error: "A category can't be placed under itself" }, 400);
      const found = await sql`select 1 from product_categories where ledger_id = ${ledgerId} and name = ${newParent} limit 1`;
      if (found.length === 0) return context.json({ error: `The parent category '${newParent}' does not exist` }, 400);
    }
    // Sub-categories and items follow the new name: "Food:Snacks" under a renamed "Food" becomes "Meals:Snacks".
    await sql`update product_categories set name = ${name} || substr(name, ${oldName.length + 1}) where ledger_id = ${ledgerId} and (name = ${oldName} or name like ${oldName.replace(/[\\%_]/g, "\\$&") + ":%"})`;
    await sql`update products_services set category = ${name} || substr(category, ${oldName.length + 1}) where ledger_id = ${ledgerId} and (category = ${oldName} or category like ${oldName.replace(/[\\%_]/g, "\\$&") + ":%"})`;
    const [row] = await sql`select id, name, created_at from product_categories where id = ${categoryId}`;
    return context.json(serialize(row as CategoryRow), 200);
  });

  app.openapi(deleteCategoryRoute, async (context) => {
    const sql = getSql();
    const { categoryId } = context.req.valid("param");
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    const found = ledgerId ? await sql`select name from product_categories where id = ${categoryId} and ledger_id = ${ledgerId} limit 1` : [];
    if (!ledgerId || found.length === 0) return context.json({ error: `No category '${categoryId}'` }, 404);
    const name = (found[0] as { name: string }).name;
    const like = name.replace(/[\\%_]/g, "\\$&") + ":%";
    // Sub-categories move up to this category's parent ("Food:Snacks" under a deleted "Food" becomes "Snacks"; under a deleted "A:Food" becomes "A:Snacks").
    const parent = name.includes(":") ? name.slice(0, name.lastIndexOf(":") + 1) : "";
    const children = (await sql`select id, name from product_categories where ledger_id = ${ledgerId} and name like ${like}`) as unknown as Array<{ id: string; name: string }>;
    const moved = children.map((child) => ({ id: child.id, from: child.name, to: parent + child.name.slice(name.length + 1) }));
    for (const move of moved) {
      const clash = await sql`select 1 from product_categories where ledger_id = ${ledgerId} and lower(name) = lower(${move.to}) and name <> ${name} and name not like ${like} limit 1`;
      if (clash.length) return context.json({ error: `Can't delete '${name}': a category named '${move.to}' already exists` }, 409);
    }
    // Items directly in this category become uncategorized; items in sub-categories follow their category.
    await sql`update products_services set category = null where ledger_id = ${ledgerId} and category = ${name}`;
    for (const move of moved) {
      await sql`update product_categories set name = ${move.to} where id = ${move.id}`;
      await sql`update products_services set category = ${move.to} where ledger_id = ${ledgerId} and category = ${move.from}`;
    }
    await sql`delete from product_categories where id = ${categoryId}`;
    return context.body(null, 204);
  });
}
