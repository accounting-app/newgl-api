import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getServices, getTenantId } from "@/http/context";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

const productIdParam = zod.object({ productId: zod.string().uuid() });

const productSchema = zod.object({
  id: zod.string().uuid(),
  name: zod.string(),
  type: zod.enum(["SERVICE", "PRODUCT"]),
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
  createdAt: zod.string(),
  updatedAt: zod.string().optional()
});

const productWritableFields = {
  name: zod.string().trim().min(1).max(200),
  type: zod.enum(["SERVICE", "PRODUCT"]),
  description: zod.string().trim().min(1).max(1000).optional(),
  salesPrice: zod.number().min(0).optional(),
  incomeAccountId: zod.string().trim().min(1).optional(),
  taxable: zod.boolean().optional(),
  sku: zod.string().trim().max(100).optional(),
  category: zod.string().trim().max(200).optional(),
  purchaseDescription: zod.string().trim().max(1000).optional(),
  purchaseCost: zod.number().min(0).optional(),
  expenseAccountId: zod.string().trim().min(1).optional(),
  preferredVendorId: zod.string().trim().min(1).optional()
};

const createProductInputSchema = zod.object(productWritableFields);
// Every field explicit and optional -- see vendors.ts's own comment on
// why this isn't a spread over Object.entries(...).map(...optional()).
const updateProductInputSchema = zod.object({
  name: productWritableFields.name.optional(),
  type: productWritableFields.type.optional(),
  description: productWritableFields.description,
  salesPrice: productWritableFields.salesPrice,
  incomeAccountId: productWritableFields.incomeAccountId,
  taxable: productWritableFields.taxable,
  sku: zod.string().trim().max(100).nullable().optional(),
  category: zod.string().trim().max(200).nullable().optional(),
  purchaseDescription: zod.string().trim().max(1000).nullable().optional(),
  purchaseCost: zod.number().min(0).nullable().optional(),
  expenseAccountId: zod.string().trim().min(1).nullable().optional(),
  preferredVendorId: zod.string().trim().min(1).nullable().optional(),
  status: zod.enum(["ACTIVE", "ARCHIVED"]).optional()
});

type ProductRow = {
  id: string;
  name: string;
  type: "SERVICE" | "PRODUCT";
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
  created_at: Date;
  updated_at?: Date;
};

function serialize(row: ProductRow) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    description: row.description ?? undefined,
    salesPrice: row.sales_price != null ? Number(row.sales_price) : undefined,
    incomeAccountId: row.income_account_id ?? undefined,
    status: row.status,
    taxable: Boolean(row.taxable),
    sku: row.sku || undefined,
    category: row.category || undefined,
    purchaseDescription: row.purchase_description || undefined,
    purchaseCost: row.purchase_cost != null ? Number(row.purchase_cost) : undefined,
    expenseAccountId: row.expense_account_id || undefined,
    preferredVendorId: row.preferred_vendor_id || undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: (row.updated_at ?? row.created_at).toISOString()
  };
}

const listProductsRoute = createRoute({
  method: "get",
  path: "/api/products-services",
  responses: {
    200: {
      content: { "application/json": { schema: zod.array(productSchema) } },
      description: "Every product/service item for the caller's currently active company"
    }
  }
});

const createProductRoute = createRoute({
  method: "post",
  path: "/api/products-services",
  request: { body: { content: { "application/json": { schema: createProductInputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: productSchema } }, description: "The newly created item" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No active company for this request" }
  }
});

const updateProductRoute = createRoute({
  method: "patch",
  path: "/api/products-services/{productId}",
  request: { params: productIdParam, body: { content: { "application/json": { schema: updateProductInputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: productSchema } }, description: "The updated item" },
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

/**
 * Products & Services catalog, scoped to the caller's CURRENTLY ACTIVE
 * company only -- shared between Sales & Get Paid and Customer Hub, same
 * scoping/pattern as vendors.ts/customers.ts.
 */
export function productServiceRoutes(app: OpenAPIHono): void {
  app.openapi(listProductsRoute, async (context) => {
    const tenantId = getTenantId(context);
    const ledgerName = getLedgerName(context);
    const sql = getSql();

    const rows = await sql`
      select p.id, p.name, p.type, p.description, p.sales_price, p.income_account_id, p.status, p.taxable, p.sku, p.category, p.purchase_description, p.purchase_cost, p.expense_account_id, p.preferred_vendor_id, p.created_at, p.updated_at
      from products_services p
      join ledgers l on l.id = p.ledger_id
      where l.tenant_id = ${tenantId} and l.name = ${ledgerName}
      order by p.created_at asc
    `;

    return context.json(rows.map((row: unknown) => serialize(row as ProductRow)), 200);
  });

  app.openapi(createProductRoute, async (context) => {
    const tenantId = getTenantId(context);
    const ledgerName = getLedgerName(context);
    const input = context.req.valid("json");
    const sql = getSql();

    const ledgerRows = await sql`
      select id from ledgers where tenant_id = ${tenantId} and name = ${ledgerName} limit 1
    `;
    if (ledgerRows.length === 0) {
      return context.json({ error: "No active company for this request" }, 404);
    }
    const ledgerId = (ledgerRows[0] as { id: string }).id;

    // With no income account chosen, a service posts to "Services" and a product to "Sales of Product Income"
    // (when the company has them), instead of whichever income account happens to be first.
    let incomeAccountId = input.incomeAccountId ?? null;
    if (!incomeAccountId) {
      const wanted = input.type === "SERVICE" ? "Services" : "Sales of Product Income";
      const accounts = await getServices(context).accountService.listAccounts();
      incomeAccountId = accounts.find((account) => account.category === "INCOME" && account.name === wanted)?.id ?? null;
    }

    const [inserted] = await sql`
      insert into products_services (ledger_id, name, type, description, sales_price, income_account_id, taxable, sku, category, purchase_description, purchase_cost, expense_account_id, preferred_vendor_id)
      values (${ledgerId}, ${input.name}, ${input.type}, ${input.description ?? null}, ${input.salesPrice ?? null}, ${incomeAccountId}, ${input.taxable ?? false}, ${input.sku || null}, ${input.category || null}, ${input.purchaseDescription || null}, ${input.purchaseCost ?? null}, ${input.expenseAccountId || null}, ${input.preferredVendorId || null})
      returning id, name, type, description, sales_price, income_account_id, status, taxable, sku, category, purchase_description, purchase_cost, expense_account_id, preferred_vendor_id, created_at, updated_at
    `;

    return context.json(serialize(inserted as ProductRow), 200);
  });

  app.openapi(updateProductRoute, async (context) => {
    const tenantId = getTenantId(context);
    const { productId } = context.req.valid("param");
    const patch = context.req.valid("json");
    const sql = getSql();

    const existingRows = await sql`
      select p.id, p.name, p.type, p.description, p.sales_price, p.income_account_id, p.status, p.taxable, p.sku, p.category, p.purchase_description, p.purchase_cost, p.expense_account_id, p.preferred_vendor_id
      from products_services p
      join ledgers l on l.id = p.ledger_id
      where l.tenant_id = ${tenantId} and p.id = ${productId}
      limit 1
    `;
    if (existingRows.length === 0) {
      return context.json({ error: `No item '${productId}' for this company` }, 404);
    }
    const current = existingRows[0] as ProductRow;

    const next = {
      name: patch.name ?? current.name,
      type: patch.type ?? current.type,
      description: patch.description !== undefined ? patch.description : (current.description ?? undefined),
      salesPrice: patch.salesPrice !== undefined ? patch.salesPrice : current.sales_price != null ? Number(current.sales_price) : undefined,
      incomeAccountId: patch.incomeAccountId !== undefined ? patch.incomeAccountId : (current.income_account_id ?? undefined),
      status: patch.status ?? current.status,
      taxable: patch.taxable ?? Boolean(current.taxable),
      sku: patch.sku !== undefined ? patch.sku : current.sku,
      category: patch.category !== undefined ? patch.category : current.category,
      purchaseDescription: patch.purchaseDescription !== undefined ? patch.purchaseDescription : current.purchase_description,
      purchaseCost: patch.purchaseCost !== undefined ? patch.purchaseCost : current.purchase_cost != null ? Number(current.purchase_cost) : null,
      expenseAccountId: patch.expenseAccountId !== undefined ? patch.expenseAccountId : current.expense_account_id,
      preferredVendorId: patch.preferredVendorId !== undefined ? patch.preferredVendorId : current.preferred_vendor_id
    };

    const [updated] = await sql`
      update products_services set
        name = ${next.name},
        type = ${next.type},
        description = ${next.description ?? null},
        sales_price = ${next.salesPrice ?? null},
        income_account_id = ${next.incomeAccountId ?? null},
        status = ${next.status},
        taxable = ${next.taxable},
        sku = ${next.sku || null},
        category = ${next.category || null},
        purchase_description = ${next.purchaseDescription || null},
        purchase_cost = ${next.purchaseCost ?? null},
        expense_account_id = ${next.expenseAccountId || null},
        preferred_vendor_id = ${next.preferredVendorId || null},
        updated_at = now()
      where id = ${productId}
      returning id, name, type, description, sales_price, income_account_id, status, taxable, sku, category, purchase_description, purchase_cost, expense_account_id, preferred_vendor_id, created_at, updated_at
    `;

    return context.json(serialize(updated as ProductRow), 200);
  });

  app.openapi(deleteProductRoute, async (context) => {
    const tenantId = getTenantId(context);
    const { productId } = context.req.valid("param");
    const sql = getSql();

    const rows = await sql`
      delete from products_services p
      using ledgers l
      where p.ledger_id = l.id and l.tenant_id = ${tenantId} and p.id = ${productId}
      returning p.id
    `;
    if (rows.length === 0) {
      return context.json({ error: `No item '${productId}' for this company` }, 404);
    }

    return context.body(null, 204);
  });
}
