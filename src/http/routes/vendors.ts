import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getServices, getTenantId } from "@/http/context";
import { checkCustomValues, EXTRA_COLUMNS, extraOutputFields, extraWritableFields, mergeCustomValues, serializeExtras, syncOpeningBalance, type ExtraRow } from "@/http/contact-extra-fields";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

const vendorIdParam = zod.object({ vendorId: zod.string().uuid() });

// Optional text fields of the vendor panel: [API name, column, max length]. Sending null or an
// empty string clears a field; leaving it out keeps it as it is.
const TEXT_FIELDS = [
  ["companyName", "company_name", 200],
  ["email", "email", 200],
  ["phone", "phone", 50],
  ["taxId", "tax_id", 50],
  ["defaultExpenseAccountId", "default_expense_account_id", 100],
  ["title", "title", 40],
  ["firstName", "first_name", 100],
  ["middleName", "middle_name", 100],
  ["lastName", "last_name", 100],
  ["suffix", "suffix", 40],
  ["cc", "cc", 200],
  ["bcc", "bcc", 200],
  ["mobile", "mobile", 50],
  ["fax", "fax", 50],
  ["other", "other", 100],
  ["website", "website", 200],
  ["printName", "print_name", 200],
  ["street1", "street1", 200],
  ["street2", "street2", 200],
  ["city", "city", 100],
  ["state", "state", 100],
  ["zip", "zip", 20],
  ["country", "country", 100],
  ["notes", "notes", 4000],
  ["accountNo", "account_no", 100]
] as const;
type TextKey = (typeof TEXT_FIELDS)[number][0];
type TextColumn = (typeof TEXT_FIELDS)[number][1];

const TERMS = ["RECEIPT", "NET_15", "NET_30", "NET_60"] as const;
const ADDRESS_PARTS = ["street1", "street2", "city", "state", "zip", "country"] as const;

const textInput = (max: number) => zod.string().trim().max(max).nullable().optional();
const textShape = Object.fromEntries(TEXT_FIELDS.map(([key, , max]) => [key, textInput(max)])) as Record<TextKey, ReturnType<typeof textInput>>;
const textOutputShape = Object.fromEntries(TEXT_FIELDS.map(([key]) => [key, zod.string().optional()])) as Record<TextKey, zod.ZodOptional<zod.ZodString>>;

const vendorSchema = zod.object({
  id: zod.string().uuid(),
  name: zod.string(),
  ...textOutputShape,
  address: zod.string().optional(),
  terms: zod.enum(TERMS).optional(),
  achAccountLast4: zod.string().optional(),
  achRouting: zod.string().optional(),
  is1099Contractor: zod.boolean(),
  w9Received: zod.boolean(),
  status: zod.enum(["ACTIVE", "ARCHIVED"]),
  ...extraOutputFields,
  createdAt: zod.string()
});

// `name` is the only required field. `address` may still be sent as one line, but when any of the
// street/city/state/zip/country parts is sent the server builds the line from them.
const vendorWritableFields = {
  ...textShape,
  address: textInput(500),
  terms: zod.enum(TERMS).nullable().optional(),
  achRouting: zod.string().trim().regex(/^[0-9]{9}$/, "Routing number is 9 digits.").nullable().optional(),
  // Write-only: the full bank account number is used to keep its last four digits and is never stored or returned.
  achAccountNumber: zod.string().trim().regex(/^[0-9]{5,17}$/, "Bank account number is 5-17 digits.").nullable().optional(),
  is1099Contractor: zod.boolean().optional(),
  w9Received: zod.boolean().optional(),
  ...extraWritableFields
};

const createVendorInputSchema = zod.object({ name: zod.string().trim().min(1).max(200), ...vendorWritableFields });
const updateVendorInputSchema = zod.object({
  name: zod.string().trim().min(1).max(200).optional(),
  ...vendorWritableFields,
  status: zod.enum(["ACTIVE", "ARCHIVED"]).optional()
});

type VendorRow = {
  id: string;
  name: string;
  address: string | null;
  terms: (typeof TERMS)[number] | null;
  ach_account_last4: string | null;
  ach_routing: string | null;
  is_1099_contractor: boolean;
  w9_received: boolean;
  status: "ACTIVE" | "ARCHIVED";
  created_at: Date;
} & Record<TextColumn, string | null> &
  ExtraRow;

const VENDOR_COLUMNS = [
  "id",
  "name",
  "address",
  "terms",
  "ach_account_last4",
  "ach_routing",
  "is_1099_contractor",
  "w9_received",
  "status",
  "created_at",
  ...EXTRA_COLUMNS,
  ...TEXT_FIELDS.map(([, column]) => column)
];
const COLUMN_LIST = VENDOR_COLUMNS.map((column) => `v.${column}`).join(", ");

/** One line like "street, street 2, city, state zip, country"; empty parts are skipped. */
export function composeVendorAddress(parts: Partial<Record<(typeof ADDRESS_PARTS)[number], string | null | undefined>>): string | null {
  const clean = (value?: string | null) => value?.trim() ?? "";
  const stateZip = [clean(parts.state), clean(parts.zip)].filter(Boolean).join(" ");
  const line = [clean(parts.street1), clean(parts.street2), clean(parts.city), stateZip, clean(parts.country)].filter(Boolean).join(", ");
  return line === "" ? null : line;
}

const emptyToNull = (value: string | null | undefined): string | null => (value === undefined || value === null || value.trim() === "" ? null : value.trim());

function serialize(row: VendorRow) {
  const text = Object.fromEntries(TEXT_FIELDS.map(([key, column]) => [key, row[column] ?? undefined])) as Record<TextKey, string | undefined>;
  return {
    id: row.id,
    name: row.name,
    ...text,
    address: row.address ?? undefined,
    terms: row.terms ?? undefined,
    achAccountLast4: row.ach_account_last4 ?? undefined,
    achRouting: row.ach_routing ?? undefined,
    is1099Contractor: row.is_1099_contractor,
    w9Received: row.w9_received,
    status: row.status,
    ...serializeExtras(row),
    createdAt: row.created_at.toISOString()
  };
}

// Transaction types that belong to the vendor side of the books (a bill posts as an EXPENSE).
const VENDOR_TRANSACTION_TYPES = ["EXPENSE", "CHECK", "BILL_PAYMENT", "VENDOR_CREDIT", "CREDIT_CARD_CREDIT"] as const;

const mergeVendorsInputSchema = zod.object({ intoVendorId: zod.string().uuid() });

const mergeVendorsRoute = createRoute({
  method: "post",
  path: "/api/vendors/{vendorId}/merge",
  request: { params: vendorIdParam, body: { content: { "application/json": { schema: mergeVendorsInputSchema } }, required: true } },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: zod.object({
            vendor: vendorSchema,
            moved: zod.object({ transactions: zod.number(), bills: zod.number(), receipts: zod.number() })
          })
        }
      },
      description: "The vendor everything was moved into, and how much was moved"
    },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "A vendor can't be merged into itself" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such vendor for this company" }
  }
});

const listVendorsRoute = createRoute({
  method: "get",
  path: "/api/vendors",
  responses: {
    200: {
      content: { "application/json": { schema: zod.array(vendorSchema) } },
      description: "Every vendor for the caller's currently active company"
    }
  }
});

const createVendorRoute = createRoute({
  method: "post",
  path: "/api/vendors",
  request: { body: { content: { "application/json": { schema: createVendorInputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: vendorSchema } }, description: "The newly created vendor" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "A custom field value doesn't match this company's custom fields" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No active company for this request" }
  }
});

const updateVendorRoute = createRoute({
  method: "patch",
  path: "/api/vendors/{vendorId}",
  request: { params: vendorIdParam, body: { content: { "application/json": { schema: updateVendorInputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: vendorSchema } }, description: "The updated vendor" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "A custom field value doesn't match this company's custom fields" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such vendor for this company" }
  }
});

const deleteVendorRoute = createRoute({
  method: "delete",
  path: "/api/vendors/{vendorId}",
  request: { params: vendorIdParam },
  responses: {
    204: { description: "Vendor deleted" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such vendor for this company" },
    409: { content: { "application/json": { schema: errorResponseSchema } }, description: "This vendor has bills against it -- archive it instead of deleting" }
  }
});

/**
 * Vendor directory, scoped to the caller's CURRENTLY ACTIVE company only --
 * same scoping rule as ledger-files.ts. `is1099Contractor` is what the
 * Team ▸ Contractors and Expenses & Bills ▸ 1099s screens filter/aggregate
 * on; there's no separate contractor table.
 */
export function vendorRoutes(app: OpenAPIHono): void {
  app.openapi(listVendorsRoute, async (context) => {
    const tenantId = getTenantId(context);
    const ledgerName = getLedgerName(context);
    const sql = getSql();

    const rows = await sql.unsafe(
      `select ${COLUMN_LIST}
       from vendors v
       join ledgers l on l.id = v.ledger_id
       where l.tenant_id = $1 and l.name = $2
       order by v.created_at asc`,
      [tenantId, ledgerName]
    );

    return context.json(rows.map((row: unknown) => serialize(row as VendorRow)), 200);
  });

  app.openapi(createVendorRoute, async (context) => {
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

    const customProblem = await checkCustomValues(ledgerId, "VENDOR", input.customValues);
    if (customProblem) return context.json({ error: customProblem }, 400);

    const values: Record<string, unknown> = { ledger_id: ledgerId, name: input.name };
    for (const [key, column] of TEXT_FIELDS) values[column] = emptyToNull(input[key]);
    values.custom_values = JSON.stringify(mergeCustomValues(null, input.customValues ?? {}));
    values.terms = input.terms ?? null;
    values.ach_routing = emptyToNull(input.achRouting);
    values.ach_account_last4 = input.achAccountNumber ? input.achAccountNumber.slice(-4) : null;
    // The one-line address: built from the parts when there are any, else the line that was sent.
    values.address = ADDRESS_PARTS.some((part) => emptyToNull(input[part]) !== null) ? composeVendorAddress(input) : emptyToNull(input.address);
    values.is_1099_contractor = input.is1099Contractor ?? false;
    values.w9_received = input.w9Received ?? false;

    const columns = Object.keys(values);
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(", ");
    const insertedRows = await sql.unsafe(
      `insert into vendors (${columns.join(", ")}) values (${placeholders}) returning ${VENDOR_COLUMNS.join(", ")}`,
      columns.map((column) => values[column])
    );
    const inserted = insertedRows[0] as VendorRow;
    if (input.openingBalance || input.openingBalanceDate) {
      await syncOpeningBalance({ table: "vendors", kind: "VENDOR", id: inserted.id, name: inserted.name, services: getServices(context), current: null, amount: input.openingBalance ?? null, date: input.openingBalanceDate ?? null });
      const refreshed = await sql.unsafe(`select ${VENDOR_COLUMNS.join(", ")} from vendors where id = $1`, [inserted.id]);
      return context.json(serialize(refreshed[0] as VendorRow), 200);
    }

    return context.json(serialize(inserted), 200);
  });

  app.openapi(updateVendorRoute, async (context) => {
    const tenantId = getTenantId(context);
    const { vendorId } = context.req.valid("param");
    const patch = context.req.valid("json");
    const sql = getSql();

    const existingRows = await sql.unsafe(
      `select ${COLUMN_LIST}, v.ledger_id
       from vendors v
       join ledgers l on l.id = v.ledger_id
       where l.tenant_id = $1 and v.id = $2
       limit 1`,
      [tenantId, vendorId]
    );
    if (existingRows.length === 0) {
      return context.json({ error: `No vendor '${vendorId}' for this company` }, 404);
    }
    const current = existingRows[0] as VendorRow & { ledger_id: string };

    // Only what was sent changes; null or an empty string clears a field.
    const changes: Record<string, unknown> = {};
    if (patch.name !== undefined) changes.name = patch.name;
    for (const [key, column] of TEXT_FIELDS) if (patch[key] !== undefined) changes[column] = emptyToNull(patch[key]);
    if (patch.terms !== undefined) changes.terms = patch.terms;
    if (patch.achRouting !== undefined) changes.ach_routing = emptyToNull(patch.achRouting);
    if (patch.achAccountNumber !== undefined) changes.ach_account_last4 = patch.achAccountNumber ? patch.achAccountNumber.slice(-4) : null;
    if (patch.is1099Contractor !== undefined) changes.is_1099_contractor = patch.is1099Contractor;
    if (patch.w9Received !== undefined) changes.w9_received = patch.w9Received;
    if (patch.status !== undefined) changes.status = patch.status;
    // The one-line address follows its parts when any part is sent; a bare `address` still works.
    if (ADDRESS_PARTS.some((part) => patch[part] !== undefined)) {
      const merged = Object.fromEntries(ADDRESS_PARTS.map((part) => [part, patch[part] !== undefined ? patch[part] : current[part]]));
      changes.address = composeVendorAddress(merged);
    } else if (patch.address !== undefined) {
      changes.address = emptyToNull(patch.address);
    }

    const customProblem = await checkCustomValues(current.ledger_id, "VENDOR", patch.customValues);
    if (customProblem) return context.json({ error: customProblem }, 400);
    if (patch.customValues !== undefined) changes.custom_values = JSON.stringify(mergeCustomValues(current.custom_values, patch.customValues));

    const changed = Object.keys(changes);
    let updated: unknown = current;
    if (changed.length > 0) {
      const assignments = changed.map((column, i) => `${column} = $${i + 1}`).join(", ");
      const rows = await sql.unsafe(
        `update vendors set ${assignments}, updated_at = now() where id = $${changed.length + 1} returning ${VENDOR_COLUMNS.join(", ")}`,
        [...changed.map((column) => changes[column]), vendorId]
      );
      updated = rows[0];
    }

    if (patch.openingBalance !== undefined || patch.openingBalanceDate !== undefined) {
      await syncOpeningBalance({ table: "vendors", kind: "VENDOR", id: vendorId, name: (updated as VendorRow).name, services: getServices(context), current: updated as VendorRow, amount: patch.openingBalance, date: patch.openingBalanceDate });
      const refreshed = await sql.unsafe(`select ${VENDOR_COLUMNS.join(", ")} from vendors where id = $1`, [vendorId]);
      updated = refreshed[0];
    }

    return context.json(serialize(updated as VendorRow), 200);
  });

  // Merge contacts, like QuickBooks: every transaction, bill and receipt of the first vendor moves to the
  // second, then the first vendor is deleted along with its own details.
  app.openapi(mergeVendorsRoute, async (context) => {
    const tenantId = getTenantId(context);
    const ledgerName = getLedgerName(context);
    const { vendorId } = context.req.valid("param");
    const { intoVendorId } = context.req.valid("json");
    const sql = getSql();
    const { transactionService } = getServices(context);

    if (vendorId === intoVendorId) {
      return context.json({ error: "A vendor can't be merged into itself" }, 400);
    }

    const rows = await sql.unsafe(
      `select ${COLUMN_LIST}
       from vendors v
       join ledgers l on l.id = v.ledger_id
       where l.tenant_id = $1 and l.name = $2 and v.id in ($3, $4)`,
      [tenantId, ledgerName, vendorId, intoVendorId]
    );
    const from = (rows as VendorRow[]).find((row) => row.id === vendorId);
    const into = (rows as VendorRow[]).find((row) => row.id === intoVendorId);
    if (!from) return context.json({ error: `No vendor '${vendorId}' for this company` }, 404);
    if (!into) return context.json({ error: `No vendor '${intoVendorId}' for this company` }, 404);

    // The ledger first (renaming is repeatable, so a retry after a failure finishes the job), then the
    // linked records and the old vendor together in one database transaction.
    // A customer or employee may carry the same name as this vendor. Transactions only hold the name as
    // text, so renaming them all would also move that customer's or employee's transactions. In that case
    // only the vendor side (expenses, bills, checks and bill payments) is renamed.
    const sharedName = await sql`
      select 1 from (
        select c.name, c.ledger_id from customers c
        union all
        select e.name, e.ledger_id from employees e
      ) people
      join ledgers l on l.id = people.ledger_id
      where l.tenant_id = ${tenantId} and l.name = ${ledgerName} and lower(btrim(people.name)) = ${from.name.trim().toLowerCase()}
      limit 1
    `;
    const transactions = await transactionService.renamePayee(from.name, into.name, sharedName.length > 0 ? VENDOR_TRANSACTION_TYPES : undefined);
    const moved = await sql.begin(async (tx) => {
      const bills = await tx`update bills set vendor_id = ${into.id} where vendor_id = ${from.id} returning id`;
      const receipts = await tx`update receipts set vendor_id = ${into.id} where vendor_id = ${from.id} returning id`;
      await tx`update contact_notes set vendor_id = ${into.id} where vendor_id = ${from.id}`;
      await tx`update contact_tasks set vendor_id = ${into.id} where vendor_id = ${from.id}`;
      await tx`delete from vendors where id = ${from.id}`;
      return { bills: bills.length, receipts: receipts.length };
    });

    return context.json({ vendor: serialize(into), moved: { transactions, ...moved } }, 200);
  });

  app.openapi(deleteVendorRoute, async (context) => {
    const tenantId = getTenantId(context);
    const { vendorId } = context.req.valid("param");
    const sql = getSql();

    let rows: unknown[];
    try {
      rows = await sql`
        delete from vendors v
        using ledgers l
        where v.ledger_id = l.id and l.tenant_id = ${tenantId} and v.id = ${vendorId}
        returning v.id
      `;
    } catch (error) {
      // Postgres foreign_key_violation -- this vendor has bills against it
      // (bills.vendor_id has no cascade, on purpose: see
      // 20260907020000_create_bills.sql). Archive instead of delete.
      if (error instanceof Error && "errno" in error && (error as { errno?: string }).errno === "23503") {
        return context.json({ error: "This vendor has bills against it -- archive it instead of deleting" }, 409);
      }
      throw error;
    }
    if (rows.length === 0) {
      return context.json({ error: `No vendor '${vendorId}' for this company` }, 404);
    }

    return context.body(null, 204);
  });
}
