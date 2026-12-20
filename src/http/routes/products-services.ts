import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getServices, getTenantId, getUserEmail } from "@/http/context";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

const productIdParam = zod.object({ productId: zod.string().uuid() });
const itemType = zod.enum(["SERVICE", "PRODUCT", "INVENTORY"]);

const productSchema = zod.object({
  id: zod.string().uuid(),
  name: zod.string(),
  /** SERVICE, PRODUCT (a non-inventory item) or INVENTORY (stock is counted). */
  type: itemType,
  description: zod.string().optional(),
  salesPrice: zod.number().optional(),
  incomeAccountId: zod.string().optional(),
  status: zod.enum(["ACTIVE", "ARCHIVED"]),
  taxable: zod.boolean(),
  sku: zod.string().optional(),
  category: zod.string().optional(),
  purchaseDescription: zod.string().optional(),
  purchaseCost: zod.number().optional(),
  expenseAccountId: zod.string().optional(),
  preferredVendorId: zod.string().optional(),
  /** Inventory items: what is on hand now (the opening count plus adjustments, less what invoices sold). */
  quantityOnHand: zod.number().optional(),
  reorderPoint: zod.number().optional(),
  inventoryAssetAccountId: zod.string().optional(),
  stockAsOf: zod.string().optional(),
  /** A sub-item's parent item. */
  parentId: zod.string().uuid().optional(),
  className: zod.string().optional(),
  locationName: zod.string().optional(),
  createdAt: zod.string(),
  updatedAt: zod.string().optional()
});

const productWritableFields = {
  name: zod.string().trim().min(1).max(200),
  type: itemType,
  description: zod.string().trim().min(1).max(1000).optional(),
  salesPrice: zod.number().min(0).optional(),
  incomeAccountId: zod.string().trim().min(1).optional(),
  taxable: zod.boolean().optional(),
  sku: zod.string().trim().max(100).optional(),
  category: zod.string().trim().max(200).optional(),
  purchaseDescription: zod.string().trim().max(1000).optional(),
  purchaseCost: zod.number().min(0).optional(),
  expenseAccountId: zod.string().trim().min(1).optional(),
  preferredVendorId: zod.string().trim().min(1).optional(),
  /** Inventory items: the count when stock tracking starts, as of `stockAsOf`. */
  quantityOnHand: zod.number().min(0).optional(),
  reorderPoint: zod.number().min(0).optional(),
  inventoryAssetAccountId: zod.string().trim().min(1).optional(),
  stockAsOf: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  parentId: zod.string().uuid().optional(),
  className: zod.string().trim().max(200).optional(),
  locationName: zod.string().trim().max(200).optional()
};

const createProductInputSchema = zod.object(productWritableFields);
// Every field explicit and optional -- see vendors.ts's own comment on
// why this isn't a spread over Object.entries(...).map(...optional()).
// A field that can be emptied accepts null: that clears it.
const updateProductInputSchema = zod.object({
  name: productWritableFields.name.optional(),
  type: productWritableFields.type.optional(),
  description: zod.string().trim().min(1).max(1000).nullable().optional(),
  salesPrice: zod.number().min(0).nullable().optional(),
  incomeAccountId: productWritableFields.incomeAccountId,
  taxable: productWritableFields.taxable,
  sku: zod.string().trim().max(100).nullable().optional(),
  category: zod.string().trim().max(200).nullable().optional(),
  purchaseDescription: zod.string().trim().max(1000).nullable().optional(),
  purchaseCost: zod.number().min(0).nullable().optional(),
  expenseAccountId: zod.string().trim().min(1).nullable().optional(),
  preferredVendorId: zod.string().trim().min(1).nullable().optional(),
  reorderPoint: zod.number().min(0).nullable().optional(),
  inventoryAssetAccountId: zod.string().trim().min(1).nullable().optional(),
  parentId: zod.string().uuid().nullable().optional(),
  className: zod.string().trim().max(200).nullable().optional(),
  locationName: zod.string().trim().max(200).nullable().optional(),
  status: zod.enum(["ACTIVE", "ARCHIVED"]).optional()
});

type ProductRow = {
  id: string;
  name: string;
  type: "SERVICE" | "PRODUCT" | "INVENTORY";
  description: string | null;
  sales_price: string | null;
  income_account_id: string | null;
  status: "ACTIVE" | "ARCHIVED";
  taxable: boolean;
  sku: string | null;
  category: string | null;
  purchase_description: string | null;
  purchase_cost: string | null;
  expense_account_id: string | null;
  preferred_vendor_id: string | null;
  opening_quantity: string | null;
  reorder_point: string | null;
  inventory_asset_account_id: string | null;
  stock_as_of: Date | string | null;
  parent_id: string | null;
  class_name: string | null;
  location_name: string | null;
  sold_quantity: string | null;
  created_at: Date;
  updated_at?: Date;
};

const num = (value: string | null) => (value != null ? Number(value) : undefined);
const dateText = (value: Date | string | null) => (value == null ? undefined : typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10));

function serialize(row: ProductRow) {
  const inventory = row.type === "INVENTORY";
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    description: row.description ?? undefined,
    salesPrice: num(row.sales_price),
    incomeAccountId: row.income_account_id ?? undefined,
    status: row.status,
    taxable: Boolean(row.taxable),
    sku: row.sku || undefined,
    category: row.category || undefined,
    purchaseDescription: row.purchase_description || undefined,
    purchaseCost: num(row.purchase_cost),
    expenseAccountId: row.expense_account_id || undefined,
    preferredVendorId: row.preferred_vendor_id || undefined,
    quantityOnHand: inventory ? Number(row.opening_quantity ?? 0) - Number(row.sold_quantity ?? 0) : undefined,
    reorderPoint: inventory ? num(row.reorder_point) : undefined,
    inventoryAssetAccountId: inventory ? row.inventory_asset_account_id || undefined : undefined,
    stockAsOf: inventory ? dateText(row.stock_as_of) : undefined,
    parentId: row.parent_id ?? undefined,
    className: row.class_name || undefined,
    locationName: row.location_name || undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: (row.updated_at ?? row.created_at).toISOString()
  };
}

// What invoices have sold of an item: the quantity on its lines (a line with no quantity counts as one).
const SOLD_QUANTITY = `(select coalesce(sum(coalesce((line->>'qty')::numeric, 1)), 0)
  from invoices inv, jsonb_array_elements(coalesce(inv.lines, '[]'::jsonb)) line
  where inv.ledger_id = p.ledger_id and inv.status <> 'VOID' and line->>'productServiceId' = p.id::text)`;
const COLUMNS = `p.id, p.name, p.type, p.description, p.sales_price, p.income_account_id, p.status, p.taxable, p.sku, p.category, p.purchase_description, p.purchase_cost, p.expense_account_id, p.preferred_vendor_id,
  p.opening_quantity, p.reorder_point, p.inventory_asset_account_id, p.stock_as_of, p.parent_id, p.class_name, p.location_name, p.created_at, p.updated_at, ${SOLD_QUANTITY} as sold_quantity`;

type Sql = ReturnType<typeof getSql>;
async function fetchProduct(sql: Sql, ledgerId: string, productId: string): Promise<ProductRow | undefined> {
  const rows = await sql.unsafe(`select ${COLUMNS} from products_services p where p.ledger_id = $1 and p.id = $2 limit 1`, [ledgerId, productId]);
  return rows[0] as ProductRow | undefined;
}

type Change = { field: string; from: unknown; to: unknown };
const TRACKED: { field: string; label: string; read: (row: ProductRow) => unknown }[] = [
  { field: "name", label: "Name", read: (r) => r.name },
  { field: "type", label: "Type", read: (r) => r.type },
  { field: "description", label: "Description", read: (r) => r.description },
  { field: "salesPrice", label: "Sales price", read: (r) => num(r.sales_price) },
  { field: "incomeAccountId", label: "Income account", read: (r) => r.income_account_id },
  { field: "taxable", label: "Taxable", read: (r) => Boolean(r.taxable) },
  { field: "sku", label: "SKU", read: (r) => r.sku },
  { field: "category", label: "Category", read: (r) => r.category },
  { field: "purchaseDescription", label: "Purchase description", read: (r) => r.purchase_description },
  { field: "purchaseCost", label: "Purchase cost", read: (r) => num(r.purchase_cost) },
  { field: "expenseAccountId", label: "Expense account", read: (r) => r.expense_account_id },
  { field: "preferredVendorId", label: "Preferred vendor", read: (r) => r.preferred_vendor_id },
  { field: "reorderPoint", label: "Reorder point", read: (r) => num(r.reorder_point) },
  { field: "inventoryAssetAccountId", label: "Inventory asset account", read: (r) => r.inventory_asset_account_id },
  { field: "parentId", label: "Parent item", read: (r) => r.parent_id },
  { field: "className", label: "Class", read: (r) => r.class_name },
  { field: "locationName", label: "Location", read: (r) => r.location_name },
  { field: "status", label: "Status", read: (r) => r.status }
];
function diff(before: ProductRow, after: ProductRow): Change[] {
  return TRACKED.flatMap(({ field, label, read }) => {
    const a = read(before) ?? null;
    const b = read(after) ?? null;
    return a === b ? [] : [{ field: label, from: a, to: b }];
  });
}
async function logAudit(sql: Sql, ledgerId: string, productId: string, productName: string, action: "CREATED" | "UPDATED" | "DELETED" | "STOCK_ADJUSTED", changes: Change[], userEmail: string | null) {
  await sql`insert into product_audit_log (ledger_id, product_id, product_name, action, changes, user_email) values (${ledgerId}, ${productId}, ${productName}, ${action}, ${JSON.stringify(changes)}::text::jsonb, ${userEmail})`;
}

async function ledgerIdFor(sql: Sql, tenantId: string, ledgerName: string): Promise<string | null> {
  const rows = await sql`select id from ledgers where tenant_id = ${tenantId} and name = ${ledgerName} limit 1`;
  return rows.length ? (rows[0] as { id: string }).id : null;
}

const listProductsRoute = createRoute({
  method: "get",
  path: "/api/products-services",
  responses: { 200: { content: { "application/json": { schema: zod.array(productSchema) } }, description: "Every product/service item for the caller's currently active company" } }
});

const createProductRoute = createRoute({
  method: "post",
  path: "/api/products-services",
  request: { body: { content: { "application/json": { schema: createProductInputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: productSchema } }, description: "The newly created item" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "The parent item is not valid" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No active company for this request" }
  }
});

const updateProductRoute = createRoute({
  method: "patch",
  path: "/api/products-services/{productId}",
  request: { params: productIdParam, body: { content: { "application/json": { schema: updateProductInputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: productSchema } }, description: "The updated item" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "The change isn't allowed" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such item for this company" }
  }
});

const deleteProductRoute = createRoute({
  method: "delete",
  path: "/api/products-services/{productId}",
  request: { params: productIdParam },
  responses: {
    204: { description: "Item deleted" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such item for this company" }
  }
});

const adjustQuantityRoute = createRoute({
  method: "post",
  path: "/api/products-services/{productId}/adjust-quantity",
  request: { params: productIdParam, body: { content: { "application/json": { schema: zod.object({ quantityOnHand: zod.number().min(0) }) } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: productSchema } }, description: "The item with its new count" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "Only inventory items have a count" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such item for this company" }
  }
});

const auditLogSchema = zod.object({
  id: zod.string().uuid(),
  productId: zod.string().uuid(),
  productName: zod.string(),
  action: zod.enum(["CREATED", "UPDATED", "DELETED", "STOCK_ADJUSTED"]),
  changes: zod.array(zod.object({ field: zod.string(), from: zod.unknown(), to: zod.unknown() })),
  userEmail: zod.string().optional(),
  createdAt: zod.string()
});
const auditLogRoute = createRoute({
  method: "get",
  path: "/api/products-services/{productId}/audit-log",
  request: { params: productIdParam },
  responses: { 200: { content: { "application/json": { schema: zod.array(auditLogSchema) } }, description: "What changed on this item, newest first (kept after the item is deleted)" } }
});

/** An item can be placed under another item of the same company (one level), never under itself or one of its own sub-items. */
async function parentProblem(sql: Sql, ledgerId: string, itemId: string | null, parentId: string): Promise<string | null> {
  if (itemId && parentId === itemId) return "An item can't be its own parent";
  const rows = await sql`select id, parent_id from products_services where id = ${parentId} and ledger_id = ${ledgerId} limit 1`;
  if (rows.length === 0) return "The parent item doesn't exist";
  if ((rows[0] as { parent_id: string | null }).parent_id) return "The parent item is itself a sub-item";
  if (itemId) {
    const children = await sql`select 1 from products_services where parent_id = ${itemId} limit 1`;
    if (children.length) return "This item has sub-items, so it can't become a sub-item";
  }
  return null;
}

/**
 * Products & Services catalog, scoped to the caller's CURRENTLY ACTIVE
 * company only -- shared between Sales & Get Paid and Customer Hub, same
 * scoping/pattern as vendors.ts/customers.ts.
 */
export function productServiceRoutes(app: OpenAPIHono): void {
  app.openapi(listProductsRoute, async (context) => {
    const sql = getSql();
    const rows = await sql.unsafe(
      `select ${COLUMNS} from products_services p join ledgers l on l.id = p.ledger_id where l.tenant_id = $1 and l.name = $2 order by p.created_at asc`,
      [getTenantId(context), getLedgerName(context)]
    );
    return context.json(rows.map((row: unknown) => serialize(row as ProductRow)), 200);
  });

  app.openapi(createProductRoute, async (context) => {
    const input = context.req.valid("json");
    const sql = getSql();
    const ledgerId = await ledgerIdFor(sql, getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json({ error: "No active company for this request" }, 404);

    if (input.parentId) {
      const problem = await parentProblem(sql, ledgerId, null, input.parentId);
      if (problem) return context.json({ error: problem }, 400);
    }

    // With no account chosen, defaults the way QuickBooks does (when the company has them): a service posts to "Services",
    // a product to "Sales of Product Income", and an inventory item's stock to "Inventory Asset" and its cost to "Cost of Goods Sold".
    const accounts = await getServices(context).accountService.listAccounts();
    const named = (name: string) => accounts.find((account) => account.name === name)?.id ?? null;
    const incomeAccountId = input.incomeAccountId ?? named(input.type === "SERVICE" ? "Services" : "Sales of Product Income");
    const inventory = input.type === "INVENTORY";
    const expenseAccountId = input.expenseAccountId ?? (inventory ? named("Cost of Goods Sold") : null);
    const inventoryAssetAccountId = inventory ? input.inventoryAssetAccountId ?? named("Inventory Asset") : null;

    const [inserted] = await sql`
      insert into products_services (ledger_id, name, type, description, sales_price, income_account_id, taxable, sku, category, purchase_description, purchase_cost, expense_account_id, preferred_vendor_id,
                                     opening_quantity, reorder_point, inventory_asset_account_id, stock_as_of, parent_id, class_name, location_name)
      values (${ledgerId}, ${input.name}, ${input.type}, ${input.description ?? null}, ${input.salesPrice ?? null}, ${incomeAccountId}, ${input.taxable ?? false}, ${input.sku || null}, ${input.category || null}, ${input.purchaseDescription || null}, ${input.purchaseCost ?? null}, ${expenseAccountId}, ${input.preferredVendorId || null},
              ${inventory ? input.quantityOnHand ?? 0 : null}, ${inventory ? input.reorderPoint ?? null : null}, ${inventoryAssetAccountId}, ${inventory ? input.stockAsOf ?? new Date().toISOString().slice(0, 10) : null}, ${input.parentId ?? null}, ${input.className || null}, ${input.locationName || null})
      returning id
    `;
    const row = (await fetchProduct(sql, ledgerId, (inserted as { id: string }).id))!;
    await logAudit(sql, ledgerId, row.id, row.name, "CREATED", [], getUserEmail(context));
    return context.json(serialize(row), 200);
  });

  app.openapi(updateProductRoute, async (context) => {
    const { productId } = context.req.valid("param");
    const patch = context.req.valid("json");
    const sql = getSql();
    const ledgerId = await ledgerIdFor(sql, getTenantId(context), getLedgerName(context));
    const current = ledgerId ? await fetchProduct(sql, ledgerId, productId) : undefined;
    if (!ledgerId || !current) return context.json({ error: `No item '${productId}' for this company` }, 404);

    // Stock is only counted for inventory items, and a non-inventory item can't start being counted: that needs an opening count.
    if (patch.type === "INVENTORY" && current.type !== "INVENTORY") return context.json({ error: "A non-inventory item or service can't be turned into an inventory item" }, 400);
    if (patch.parentId) {
      const problem = await parentProblem(sql, ledgerId, productId, patch.parentId);
      if (problem) return context.json({ error: problem }, 400);
    }

    const pick = <T>(incoming: T | undefined, existing: T): T => (incoming !== undefined ? incoming : existing);
    const next = {
      name: patch.name ?? current.name,
      type: patch.type ?? current.type,
      description: pick(patch.description, current.description),
      salesPrice: pick(patch.salesPrice, num(current.sales_price) ?? null),
      incomeAccountId: pick(patch.incomeAccountId, current.income_account_id),
      status: patch.status ?? current.status,
      taxable: patch.taxable ?? Boolean(current.taxable),
      sku: pick(patch.sku, current.sku),
      category: pick(patch.category, current.category),
      purchaseDescription: pick(patch.purchaseDescription, current.purchase_description),
      purchaseCost: pick(patch.purchaseCost, num(current.purchase_cost) ?? null),
      expenseAccountId: pick(patch.expenseAccountId, current.expense_account_id),
      preferredVendorId: pick(patch.preferredVendorId, current.preferred_vendor_id),
      reorderPoint: pick(patch.reorderPoint, num(current.reorder_point) ?? null),
      inventoryAssetAccountId: pick(patch.inventoryAssetAccountId, current.inventory_asset_account_id),
      parentId: pick(patch.parentId, current.parent_id),
      className: pick(patch.className, current.class_name),
      locationName: pick(patch.locationName, current.location_name)
    };
    // Turning an inventory item into a non-inventory one drops the stock fields.
    const stays = next.type === "INVENTORY";

    await sql`
      update products_services set
        name = ${next.name}, type = ${next.type}, description = ${next.description ?? null}, sales_price = ${next.salesPrice},
        income_account_id = ${next.incomeAccountId ?? null}, status = ${next.status}, taxable = ${next.taxable},
        sku = ${next.sku || null}, category = ${next.category || null}, purchase_description = ${next.purchaseDescription || null},
        purchase_cost = ${next.purchaseCost}, expense_account_id = ${next.expenseAccountId || null}, preferred_vendor_id = ${next.preferredVendorId || null},
        reorder_point = ${stays ? next.reorderPoint : null}, inventory_asset_account_id = ${stays ? next.inventoryAssetAccountId || null : null},
        opening_quantity = ${stays ? current.opening_quantity : null}, stock_as_of = ${stays ? current.stock_as_of : null},
        parent_id = ${next.parentId ?? null}, class_name = ${next.className || null}, location_name = ${next.locationName || null},
        updated_at = now()
      where id = ${productId}
    `;
    const updated = (await fetchProduct(sql, ledgerId, productId))!;
    const changes = diff(current, updated);
    if (changes.length) await logAudit(sql, ledgerId, productId, updated.name, "UPDATED", changes, getUserEmail(context));
    return context.json(serialize(updated), 200);
  });

  app.openapi(adjustQuantityRoute, async (context) => {
    const { productId } = context.req.valid("param");
    const { quantityOnHand } = context.req.valid("json");
    const sql = getSql();
    const ledgerId = await ledgerIdFor(sql, getTenantId(context), getLedgerName(context));
    const current = ledgerId ? await fetchProduct(sql, ledgerId, productId) : undefined;
    if (!ledgerId || !current) return context.json({ error: `No item '${productId}' for this company` }, 404);
    if (current.type !== "INVENTORY") return context.json({ error: "Only inventory items have a quantity on hand" }, 400);
    const before = Number(current.opening_quantity ?? 0) - Number(current.sold_quantity ?? 0);
    // The count is what is on the shelf now, so the opening count moves by whatever the sales since then don't explain.
    await sql`update products_services set opening_quantity = ${quantityOnHand + Number(current.sold_quantity ?? 0)}, stock_as_of = current_date, updated_at = now() where id = ${productId}`;
    await logAudit(sql, ledgerId, productId, current.name, "STOCK_ADJUSTED", [{ field: "Quantity on hand", from: before, to: quantityOnHand }], getUserEmail(context));
    return context.json(serialize((await fetchProduct(sql, ledgerId, productId))!), 200);
  });

  app.openapi(auditLogRoute, async (context) => {
    const { productId } = context.req.valid("param");
    const sql = getSql();
    const ledgerId = await ledgerIdFor(sql, getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json([], 200);
    const rows = await sql`select id, product_id, product_name, action, changes, user_email, created_at from product_audit_log where ledger_id = ${ledgerId} and product_id = ${productId} order by created_at desc`;
    return context.json(rows.map((row: unknown) => {
      const r = row as { id: string; product_id: string; product_name: string; action: "CREATED" | "UPDATED" | "DELETED" | "STOCK_ADJUSTED"; changes: Change[]; user_email: string | null; created_at: Date };
      return { id: r.id, productId: r.product_id, productName: r.product_name, action: r.action, changes: r.changes ?? [], userEmail: r.user_email ?? undefined, createdAt: r.created_at.toISOString() };
    }), 200);
  });

  app.openapi(deleteProductRoute, async (context) => {
    const { productId } = context.req.valid("param");
    const sql = getSql();
    const ledgerId = await ledgerIdFor(sql, getTenantId(context), getLedgerName(context));
    const current = ledgerId ? await fetchProduct(sql, ledgerId, productId) : undefined;
    if (!ledgerId || !current) return context.json({ error: `No item '${productId}' for this company` }, 404);
    await sql`delete from products_services where id = ${productId} and ledger_id = ${ledgerId}`;
    await logAudit(sql, ledgerId, productId, current.name, "DELETED", [], getUserEmail(context));
    return context.body(null, 204);
  });
}
