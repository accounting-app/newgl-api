import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getServices, getTenantId } from "@/http/context";
import { checkCustomValues, EXTRA_COLUMNS, extraOutputFields, extraWritableFields, mergeCustomValues, serializeExtras, syncOpeningBalance, type ExtraRow } from "@/http/contact-extra-fields";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

const customerIdParam = zod.object({ customerId: zod.string().uuid() });

// Optional text fields of the customer panel: [API name, column, max length]. Sending null or an
// empty string clears a field; leaving it out keeps it as it is.
const TEXT_FIELDS = [
  ["companyName", "company_name", 200],
  ["email", "email", 200],
  ["phone", "phone", 50],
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
  ["shippingStreet1", "shipping_street1", 200],
  ["shippingStreet2", "shipping_street2", 200],
  ["shippingCity", "shipping_city", 100],
  ["shippingState", "shipping_state", 100],
  ["shippingZip", "shipping_zip", 20],
  ["shippingCountry", "shipping_country", 100],
  ["notes", "notes", 4000],
  ["paymentMethod", "payment_method", 40],
  ["language", "language", 40],
  ["taxExemptionDetails", "tax_exemption_details", 200]
] as const;
type TextKey = (typeof TEXT_FIELDS)[number][0];
type TextColumn = (typeof TEXT_FIELDS)[number][1];

const TERMS = ["RECEIPT", "NET_15", "NET_30", "NET_60"] as const;
const DELIVERY_OPTIONS = ["PRINT_LATER", "SEND_LATER", "NONE"] as const;
const BILLING_PARTS = ["street1", "street2", "city", "state", "zip", "country"] as const;
const SHIPPING_PARTS = ["shippingStreet1", "shippingStreet2", "shippingCity", "shippingState", "shippingZip", "shippingCountry"] as const;

const textInput = (max: number) => zod.string().trim().max(max).nullable().optional();
const textShape = Object.fromEntries(TEXT_FIELDS.map(([key, , max]) => [key, textInput(max)])) as Record<TextKey, ReturnType<typeof textInput>>;
const textOutputShape = Object.fromEntries(TEXT_FIELDS.map(([key]) => [key, zod.string().optional()])) as Record<TextKey, zod.ZodOptional<zod.ZodString>>;

const customerSchema = zod.object({
  id: zod.string().uuid(),
  name: zod.string(),
  ...textOutputShape,
  address: zod.string().optional(),
  shippingAddress: zod.string().optional(),
  shippingSameAsBilling: zod.boolean(),
  isSubCustomer: zod.boolean(),
  parentCustomerId: zod.string().uuid().optional(),
  billWithParent: zod.boolean(),
  emailMarketingConsent: zod.boolean(),
  terms: zod.enum(TERMS).optional(),
  deliveryOption: zod.enum(DELIVERY_OPTIONS).optional(),
  status: zod.enum(["ACTIVE", "ARCHIVED"]),
  taxExempt: zod.boolean(),
  ...extraOutputFields,
  createdAt: zod.string()
});

// `name` is the only required field. `address` may still be sent as one line, but when any of the
// billing street/city/state/zip/country parts is sent the server builds the line from them (same for
// the shipping parts; with shippingSameAsBilling the shipping line is the billing line).
const customerWritableFields = {
  ...textShape,
  address: textInput(500),
  shippingSameAsBilling: zod.boolean().optional(),
  isSubCustomer: zod.boolean().optional(),
  parentCustomerId: zod.string().uuid().nullable().optional(),
  billWithParent: zod.boolean().optional(),
  emailMarketingConsent: zod.boolean().optional(),
  taxExempt: zod.boolean().optional(),
  terms: zod.enum(TERMS).nullable().optional(),
  deliveryOption: zod.enum(DELIVERY_OPTIONS).nullable().optional(),
  ...extraWritableFields
};

const createCustomerInputSchema = zod.object({ name: zod.string().trim().min(1).max(200), ...customerWritableFields });
const updateCustomerInputSchema = zod.object({
  name: zod.string().trim().min(1).max(200).optional(),
  ...customerWritableFields,
  status: zod.enum(["ACTIVE", "ARCHIVED"]).optional()
});

type CustomerRow = {
  id: string;
  name: string;
  address: string | null;
  shipping_address: string | null;
  shipping_same_as_billing: boolean;
  is_sub_customer: boolean;
  parent_customer_id: string | null;
  bill_with_parent: boolean;
  email_marketing_consent: boolean;
  terms: (typeof TERMS)[number] | null;
  delivery_option: (typeof DELIVERY_OPTIONS)[number] | null;
  status: "ACTIVE" | "ARCHIVED";
  tax_exempt: boolean;
  created_at: Date;
} & Record<TextColumn, string | null> &
  ExtraRow;

const CUSTOMER_COLUMNS = [
  "id",
  "name",
  "address",
  "shipping_address",
  "shipping_same_as_billing",
  "is_sub_customer",
  "parent_customer_id",
  "bill_with_parent",
  "email_marketing_consent",
  "terms",
  "delivery_option",
  "status",
  "tax_exempt",
  "created_at",
  ...EXTRA_COLUMNS,
  ...TEXT_FIELDS.map(([, column]) => column)
];
const COLUMN_LIST = CUSTOMER_COLUMNS.map((column) => `c.${column}`).join(", ");

/** One line like "street, street 2, city, state zip, country"; empty parts are skipped. */
export function composeCustomerAddress(parts: { street1?: string | null; street2?: string | null; city?: string | null; state?: string | null; zip?: string | null; country?: string | null }): string | null {
  const clean = (value?: string | null) => value?.trim() ?? "";
  const stateZip = [clean(parts.state), clean(parts.zip)].filter(Boolean).join(" ");
  const line = [clean(parts.street1), clean(parts.street2), clean(parts.city), stateZip, clean(parts.country)].filter(Boolean).join(", ");
  return line === "" ? null : line;
}

const emptyToNull = (value: string | null | undefined): string | null => (value === undefined || value === null || value.trim() === "" ? null : value.trim());

function serialize(row: CustomerRow) {
  const text = Object.fromEntries(TEXT_FIELDS.map(([key, column]) => [key, row[column] ?? undefined])) as Record<TextKey, string | undefined>;
  return {
    id: row.id,
    name: row.name,
    ...text,
    address: row.address ?? undefined,
    shippingAddress: row.shipping_address ?? undefined,
    shippingSameAsBilling: row.shipping_same_as_billing,
    isSubCustomer: row.is_sub_customer,
    parentCustomerId: row.parent_customer_id ?? undefined,
    billWithParent: row.bill_with_parent,
    emailMarketingConsent: row.email_marketing_consent,
    terms: row.terms ?? undefined,
    deliveryOption: row.delivery_option ?? undefined,
    status: row.status,
    taxExempt: Boolean(row.tax_exempt),
    ...serializeExtras(row),
    createdAt: row.created_at.toISOString()
  };
}

/** The billing and shipping lines for a customer record, as they should be stored. */
function addressLines(next: {
  address: string | null;
  sameAsBilling: boolean;
  billingParts: Record<(typeof BILLING_PARTS)[number], string | null>;
  shippingParts: Record<(typeof SHIPPING_PARTS)[number], string | null>;
  billingSent: boolean;
  shippingSent: boolean;
}): { address: string | null; shippingAddress: string | null } {
  const address = next.billingSent ? composeCustomerAddress(next.billingParts) : next.address;
  const shippingAddress = next.sameAsBilling
    ? address
    : next.shippingSent
      ? composeCustomerAddress({
          street1: next.shippingParts.shippingStreet1,
          street2: next.shippingParts.shippingStreet2,
          city: next.shippingParts.shippingCity,
          state: next.shippingParts.shippingState,
          zip: next.shippingParts.shippingZip,
          country: next.shippingParts.shippingCountry
        })
      : null;
  return { address, shippingAddress };
}

const listCustomersRoute = createRoute({
  method: "get",
  path: "/api/customers",
  responses: {
    200: {
      content: { "application/json": { schema: zod.array(customerSchema) } },
      description: "Every customer for the caller's currently active company"
    }
  }
});

const createCustomerRoute = createRoute({
  method: "post",
  path: "/api/customers",
  request: { body: { content: { "application/json": { schema: createCustomerInputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: customerSchema } }, description: "The newly created customer" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "The details don't fit together (sub-customer without a parent, consent without an email)" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No active company for this request" }
  }
});

const updateCustomerRoute = createRoute({
  method: "patch",
  path: "/api/customers/{customerId}",
  request: { params: customerIdParam, body: { content: { "application/json": { schema: updateCustomerInputSchema } }, required: true } },
  responses: {
    200: { content: { "application/json": { schema: customerSchema } }, description: "The updated customer" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "The details don't fit together (sub-customer without a parent, consent without an email)" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such customer for this company" }
  }
});

// Transaction types that belong to the customer side of the books (an invoice posts as a JOURNAL_ENTRY).
const CUSTOMER_TRANSACTION_TYPES = ["JOURNAL_ENTRY", "RECEIVE_PAYMENT", "SALES_RECEIPT", "REFUND", "CREDIT_MEMO"] as const;

const mergeCustomersRoute = createRoute({
  method: "post",
  path: "/api/customers/{customerId}/merge",
  request: { params: customerIdParam, body: { content: { "application/json": { schema: zod.object({ intoCustomerId: zod.string().uuid() }) } }, required: true } },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: zod.object({
            customer: customerSchema,
            moved: zod.object({ transactions: zod.number(), invoices: zod.number(), estimates: zod.number(), receipts: zod.number() })
          })
        }
      },
      description: "The customer everything was moved into, and how much was moved"
    },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "A customer can't be merged into itself" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such customer for this company" }
  }
});

const deleteCustomerRoute = createRoute({
  method: "delete",
  path: "/api/customers/{customerId}",
  request: { params: customerIdParam },
  responses: {
    204: { description: "Customer deleted" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "No such customer for this company" },
    409: { content: { "application/json": { schema: errorResponseSchema } }, description: "This customer has invoices/estimates against it -- archive it instead of deleting" }
  }
});


/** Checks the parts of a customer that depend on each other; returns a message, or null when fine. */
async function checkRelations(
  sql: ReturnType<typeof getSql>,
  ledgerId: string,
  selfId: string | null,
  value: { isSub: boolean; parentId: string | null; consent: boolean; email: string | null }
): Promise<string | null> {
  if (value.consent && !value.email) return "An email is needed to record the customer's marketing consent.";
  if (!value.isSub) return null;
  if (!value.parentId) return "Pick the parent customer for a sub-customer.";
  if (value.parentId === selfId) return "A customer can't be its own parent.";
  const parents = await sql`select id, parent_customer_id from customers where id = ${value.parentId} and ledger_id = ${ledgerId} limit 1`;
  if (parents.length === 0) return "The parent customer wasn't found.";
  // Walk up the chain so a customer is never its own ancestor.
  let cursor = (parents[0] as { parent_customer_id: string | null }).parent_customer_id;
  for (let depth = 0; cursor && depth < 20; depth += 1) {
    if (cursor === selfId) return "A customer can't be the parent of its own parent.";
    const next = await sql`select parent_customer_id from customers where id = ${cursor} limit 1`;
    cursor = (next[0] as { parent_customer_id: string | null } | undefined)?.parent_customer_id ?? null;
  }
  return null;
}

/**
 * Customer directory, scoped to the caller's CURRENTLY ACTIVE company only
 * -- same scoping/pattern as vendors.ts, the AP mirror of this domain.
 */
export function customerRoutes(app: OpenAPIHono): void {
  app.openapi(listCustomersRoute, async (context) => {
    const tenantId = getTenantId(context);
    const ledgerName = getLedgerName(context);
    const sql = getSql();

    const rows = await sql.unsafe(
      `select ${COLUMN_LIST}
       from customers c
       join ledgers l on l.id = c.ledger_id
       where l.tenant_id = $1 and l.name = $2
       order by c.created_at asc`,
      [tenantId, ledgerName]
    );

    return context.json(rows.map((row: unknown) => serialize(row as CustomerRow)), 200);
  });

  app.openapi(createCustomerRoute, async (context) => {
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

    const isSub = input.isSubCustomer ?? false;
    const problem = await checkRelations(sql, ledgerId, null, { isSub, parentId: input.parentCustomerId ?? null, consent: input.emailMarketingConsent ?? false, email: emptyToNull(input.email) });
    if (problem) return context.json({ error: problem }, 400);

    const customProblem = await checkCustomValues(ledgerId, "CUSTOMER", input.customValues);
    if (customProblem) return context.json({ error: customProblem }, 400);

    const values: Record<string, unknown> = { ledger_id: ledgerId, name: input.name };
    for (const [key, column] of TEXT_FIELDS) values[column] = emptyToNull(input[key]);
    values.custom_values = JSON.stringify(mergeCustomValues(null, input.customValues ?? {}));
    values.terms = input.terms ?? null;
    values.delivery_option = input.deliveryOption ?? null;
    values.is_sub_customer = isSub;
    values.parent_customer_id = isSub ? (input.parentCustomerId ?? null) : null;
    values.bill_with_parent = isSub ? (input.billWithParent ?? false) : false;
    values.email_marketing_consent = input.emailMarketingConsent ?? false;
    values.tax_exempt = input.taxExempt ?? false;
    const sameAsBilling = input.shippingSameAsBilling ?? true;
    values.shipping_same_as_billing = sameAsBilling;
    const lines = addressLines({
      address: emptyToNull(input.address),
      sameAsBilling,
      billingParts: Object.fromEntries(BILLING_PARTS.map((part) => [part, emptyToNull(input[part])])) as Record<(typeof BILLING_PARTS)[number], string | null>,
      shippingParts: Object.fromEntries(SHIPPING_PARTS.map((part) => [part, emptyToNull(input[part])])) as Record<(typeof SHIPPING_PARTS)[number], string | null>,
      billingSent: BILLING_PARTS.some((part) => emptyToNull(input[part]) !== null),
      shippingSent: SHIPPING_PARTS.some((part) => emptyToNull(input[part]) !== null)
    });
    values.address = lines.address;
    values.shipping_address = lines.shippingAddress;

    const columns = Object.keys(values);
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(", ");
    const insertedRows = await sql.unsafe(
      `insert into customers (${columns.join(", ")}) values (${placeholders}) returning ${CUSTOMER_COLUMNS.join(", ")}`,
      columns.map((column) => values[column])
    );

    const created = insertedRows[0] as CustomerRow;
    if (input.openingBalance || input.openingBalanceDate) {
      await syncOpeningBalance({ table: "customers", kind: "CUSTOMER", id: created.id, name: created.name, services: getServices(context), current: null, amount: input.openingBalance ?? null, date: input.openingBalanceDate ?? null });
      const refreshed = await sql.unsafe(`select ${CUSTOMER_COLUMNS.join(", ")} from customers where id = $1`, [created.id]);
      return context.json(serialize(refreshed[0] as CustomerRow), 200);
    }
    return context.json(serialize(created), 200);
  });

  app.openapi(updateCustomerRoute, async (context) => {
    const tenantId = getTenantId(context);
    const { customerId } = context.req.valid("param");
    const patch = context.req.valid("json");
    const sql = getSql();

    const existingRows = await sql.unsafe(
      `select ${COLUMN_LIST}, c.ledger_id
       from customers c
       join ledgers l on l.id = c.ledger_id
       where l.tenant_id = $1 and c.id = $2
       limit 1`,
      [tenantId, customerId]
    );
    if (existingRows.length === 0) {
      return context.json({ error: `No customer '${customerId}' for this company` }, 404);
    }
    const current = existingRows[0] as CustomerRow & { ledger_id: string };

    const isSub = patch.isSubCustomer ?? current.is_sub_customer;
    const parentId = patch.parentCustomerId !== undefined ? patch.parentCustomerId : current.parent_customer_id;
    const email = patch.email !== undefined ? emptyToNull(patch.email) : current.email;
    const consent = patch.emailMarketingConsent ?? current.email_marketing_consent;
    const problem = await checkRelations(sql, current.ledger_id, customerId, { isSub, parentId, consent, email });
    if (problem) return context.json({ error: problem }, 400);

    // Only what was sent changes; null or an empty string clears a field.
    const changes: Record<string, unknown> = {};
    if (patch.name !== undefined) changes.name = patch.name;
    for (const [key, column] of TEXT_FIELDS) if (patch[key] !== undefined) changes[column] = emptyToNull(patch[key]);
    if (patch.terms !== undefined) changes.terms = patch.terms;
    if (patch.deliveryOption !== undefined) changes.delivery_option = patch.deliveryOption;
    if (patch.status !== undefined) changes.status = patch.status;
    if (patch.taxExempt !== undefined) changes.tax_exempt = patch.taxExempt;
    if (patch.emailMarketingConsent !== undefined) changes.email_marketing_consent = patch.emailMarketingConsent;
    if (patch.isSubCustomer !== undefined || patch.parentCustomerId !== undefined || patch.billWithParent !== undefined) {
      changes.is_sub_customer = isSub;
      changes.parent_customer_id = isSub ? parentId : null;
      changes.bill_with_parent = isSub ? (patch.billWithParent ?? current.bill_with_parent) : false;
    }

    // The address lines follow their parts when any part is sent; a bare `address` still works.
    const sameAsBilling = patch.shippingSameAsBilling ?? current.shipping_same_as_billing;
    const billingSent = BILLING_PARTS.some((part) => patch[part] !== undefined);
    const shippingSent = SHIPPING_PARTS.some((part) => patch[part] !== undefined);
    const merged = <P extends string>(parts: readonly P[], columnOf: (part: P) => TextColumn) =>
      Object.fromEntries(parts.map((part) => [part, patch[part as unknown as TextKey] !== undefined ? emptyToNull(patch[part as unknown as TextKey]) : current[columnOf(part)]])) as Record<P, string | null>;
    if (patch.shippingSameAsBilling !== undefined || billingSent || shippingSent || patch.address !== undefined) {
      const lines = addressLines({
        address: patch.address !== undefined ? emptyToNull(patch.address) : current.address,
        sameAsBilling,
        billingParts: merged(BILLING_PARTS, (part) => part),
        shippingParts: merged(SHIPPING_PARTS, (part) => part.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`) as TextColumn),
        // A bare `address` line (no parts) replaces the billing line; otherwise the parts rebuild it.
        billingSent: billingSent || (patch.address === undefined && BILLING_PARTS.some((part) => current[part] !== null)),
        shippingSent: shippingSent || SHIPPING_PARTS.some((part) => current[part.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`) as TextColumn] !== null)
      });
      changes.address = lines.address;
      changes.shipping_address = lines.shippingAddress;
      if (patch.shippingSameAsBilling !== undefined) changes.shipping_same_as_billing = sameAsBilling;
    }

    const customProblem = await checkCustomValues(current.ledger_id, "CUSTOMER", patch.customValues);
    if (customProblem) return context.json({ error: customProblem }, 400);
    if (patch.customValues !== undefined) changes.custom_values = JSON.stringify(mergeCustomValues(current.custom_values, patch.customValues));

    const changed = Object.keys(changes);
    let updated: unknown = current;
    if (changed.length > 0) {
      const assignments = changed.map((column, i) => `${column} = $${i + 1}`).join(", ");
      const rows = await sql.unsafe(
        `update customers set ${assignments}, updated_at = now() where id = $${changed.length + 1} returning ${CUSTOMER_COLUMNS.join(", ")}`,
        [...changed.map((column) => changes[column]), customerId]
      );
      updated = rows[0];
    }

    if (patch.openingBalance !== undefined || patch.openingBalanceDate !== undefined) {
      await syncOpeningBalance({ table: "customers", kind: "CUSTOMER", id: customerId, name: (updated as CustomerRow).name, services: getServices(context), current: updated as CustomerRow, amount: patch.openingBalance, date: patch.openingBalanceDate });
      const refreshed = await sql.unsafe(`select ${CUSTOMER_COLUMNS.join(", ")} from customers where id = $1`, [customerId]);
      updated = refreshed[0];
    }

    return context.json(serialize(updated as CustomerRow), 200);
  });

  // Merge contacts, like QuickBooks: every transaction, invoice, estimate, receipt, note and task of the first
  // customer moves to the second, then the first is deleted along with its own details.
  app.openapi(mergeCustomersRoute, async (context) => {
    const tenantId = getTenantId(context);
    const ledgerName = getLedgerName(context);
    const { customerId } = context.req.valid("param");
    const { intoCustomerId } = context.req.valid("json");
    const sql = getSql();
    const { transactionService } = getServices(context);

    if (customerId === intoCustomerId) {
      return context.json({ error: "A customer can't be merged into itself" }, 400);
    }

    const rows = await sql.unsafe(
      `select ${COLUMN_LIST}
       from customers c
       join ledgers l on l.id = c.ledger_id
       where l.tenant_id = $1 and l.name = $2 and c.id in ($3, $4)`,
      [tenantId, ledgerName, customerId, intoCustomerId]
    );
    const from = (rows as CustomerRow[]).find((row) => row.id === customerId);
    const into = (rows as CustomerRow[]).find((row) => row.id === intoCustomerId);
    if (!from) return context.json({ error: `No customer '${customerId}' for this company` }, 404);
    if (!into) return context.json({ error: `No customer '${intoCustomerId}' for this company` }, 404);

    // The ledger first (renaming is repeatable, so a retry after a failure finishes the job). A vendor or employee may
    // carry the same name; transactions only hold the name as text, so then only the customer side is renamed.
    const sharedName = await sql`
      select 1 from (
        select v.name, v.ledger_id from vendors v
        union all
        select e.name, e.ledger_id from employees e
      ) people
      join ledgers l on l.id = people.ledger_id
      where l.tenant_id = ${tenantId} and l.name = ${ledgerName} and lower(btrim(people.name)) = ${from.name.trim().toLowerCase()}
      limit 1
    `;
    const transactions = await transactionService.renamePayee(from.name, into.name, sharedName.length > 0 ? CUSTOMER_TRANSACTION_TYPES : undefined);
    const moved = await sql.begin(async (tx) => {
      const invoices = await tx`update invoices set customer_id = ${into.id} where customer_id = ${from.id} returning id`;
      const estimates = await tx`update estimates set customer_id = ${into.id} where customer_id = ${from.id} returning id`;
      const receipts = await tx`update receipts set customer_id = ${into.id} where customer_id = ${from.id} returning id`;
      await tx`update contact_notes set customer_id = ${into.id} where customer_id = ${from.id}`;
      await tx`update contact_tasks set customer_id = ${into.id} where customer_id = ${from.id}`;
      // Sub-customers of the merged customer now belong to the one it was merged into.
      await tx`update customers set parent_customer_id = ${into.id} where parent_customer_id = ${from.id} and id <> ${into.id}`;
      await tx`delete from customers where id = ${from.id}`;
      return { invoices: invoices.length, estimates: estimates.length, receipts: receipts.length };
    });

    return context.json({ customer: serialize(into), moved: { transactions, ...moved } }, 200);
  });

  app.openapi(deleteCustomerRoute, async (context) => {
    const tenantId = getTenantId(context);
    const { customerId } = context.req.valid("param");
    const sql = getSql();

    let rows: unknown[];
    try {
      rows = await sql`
        delete from customers c
        using ledgers l
        where c.ledger_id = l.id and l.tenant_id = ${tenantId} and c.id = ${customerId}
        returning c.id
      `;
    } catch (error) {
      // Postgres foreign_key_violation -- once Invoices/Estimates exist
      // (Phase 1.5, Steps 7-8) they'll reference customers with no
      // cascade, same reasoning as bills.vendor_id; this catch is future-
      // proofed for that, same pattern as vendors.ts's own delete route.
      if (error instanceof Error && "errno" in error && (error as { errno?: string }).errno === "23503") {
        return context.json({ error: "This customer has invoices/estimates against it -- archive it instead of deleting" }, 409);
      }
      throw error;
    }
    if (rows.length === 0) {
      return context.json({ error: `No customer '${customerId}' for this company` }, 404);
    }

    return context.body(null, 204);
  });
}
