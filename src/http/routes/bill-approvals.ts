import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";

import { getLedgerName, getTenantId, getUserId } from "@/http/context";
import { errorResponseSchema } from "@/domain/models";
import { ConflictError } from "@/core/errors";
import { getSql } from "@/infra/postgres/client";

const settingsSchema = zod.object({ billApproval: zod.boolean(), paymentApproval: zod.boolean() });

const approvalsSchema = settingsSchema.extend({
  /** Only the company's owner approves and changes the settings. */
  canApprove: zod.boolean(),
  approved: zod.record(zod.string(), zod.object({ bill: zod.boolean(), payment: zod.boolean() }))
});

const json = <T extends zod.ZodTypeAny>(schema: T, description: string) => ({ content: { "application/json": { schema } }, description });

const getRoute = createRoute({ method: "get", path: "/api/bill-approvals", responses: { 200: json(approvalsSchema, "Settings, and which open bills are approved") } });

const settingsRoute = createRoute({
  method: "put",
  path: "/api/bill-approvals/settings",
  request: { body: { content: { "application/json": { schema: settingsSchema.partial() } }, required: true } },
  responses: { 200: json(approvalsSchema, "The new settings"), 403: json(errorResponseSchema, "Only the owner can change this") }
});

const approveRoute = createRoute({
  method: "post",
  path: "/api/bill-approvals/{billId}",
  request: {
    params: zod.object({ billId: zod.string().uuid() }),
    body: { content: { "application/json": { schema: zod.object({ step: zod.enum(["bill", "payment"]) }) } }, required: true }
  },
  responses: {
    200: json(approvalsSchema, "The bill is approved for that step"),
    403: json(errorResponseSchema, "Only the owner can approve"),
    404: json(errorResponseSchema, "No such bill"),
    409: json(errorResponseSchema, "Bill approval comes first")
  }
});

async function ledgerId(context: Context): Promise<string> {
  const rows = (await getSql()`select id from ledgers where tenant_id = ${getTenantId(context)} and name = ${getLedgerName(context)} limit 1`) as { id: string }[];
  if (rows.length === 0) throw new ConflictError("No active company for this request");
  return rows[0]!.id;
}

async function isOwner(context: Context): Promise<boolean> {
  const rows = (await getSql()`select role from memberships where tenant_id = ${getTenantId(context)} and user_id = ${getUserId(context)} limit 1`) as { role: string }[];
  return rows[0]?.role === "owner";
}

async function settingsOf(ledger: string): Promise<{ billApproval: boolean; paymentApproval: boolean }> {
  const rows = (await getSql()`select bill_approval, payment_approval from bill_approval_settings where ledger_id = ${ledger}`) as { bill_approval: boolean; payment_approval: boolean }[];
  return { billApproval: Boolean(rows[0]?.bill_approval), paymentApproval: Boolean(rows[0]?.payment_approval) };
}

async function approvalsOf(context: Context) {
  const ledger = await ledgerId(context);
  const rows = (await getSql()`select id, bill_approved_at, payment_approved_at from bills
    where ledger_id = ${ledger} and (bill_approved_at is not null or payment_approved_at is not null)`) as { id: string; bill_approved_at: Date | null; payment_approved_at: Date | null }[];
  return {
    ...(await settingsOf(ledger)),
    canApprove: await isOwner(context),
    approved: Object.fromEntries(rows.map((row) => [row.id, { bill: row.bill_approved_at !== null, payment: row.payment_approved_at !== null }]))
  };
}

/** Refuses to pay a bill that is still waiting for an approval the company has turned on. */
export async function requireApproved(context: Context, billId: string): Promise<void> {
  const ledger = await ledgerId(context);
  const settings = await settingsOf(ledger);
  if (!settings.billApproval && !settings.paymentApproval) return;
  const rows = (await getSql()`select bill_approved_at, payment_approved_at from bills where id = ${billId} and ledger_id = ${ledger}`) as { bill_approved_at: Date | null; payment_approved_at: Date | null }[];
  if (rows.length === 0) return; // The route reports the missing bill itself.
  if (settings.billApproval && !rows[0]!.bill_approved_at) throw new ConflictError("This bill needs bill approval before it can be paid.");
  if (settings.paymentApproval && !rows[0]!.payment_approved_at) throw new ConflictError("This bill needs payment approval before it can be paid.");
}

export function billApprovalRoutes(app: OpenAPIHono): void {
  app.openapi(getRoute, async (context) => context.json(await approvalsOf(context), 200));

  app.openapi(settingsRoute, async (context) => {
    if (!(await isOwner(context))) return context.json({ error: "Only the company owner can change approval settings." }, 403);
    const ledger = await ledgerId(context);
    const next = { ...(await settingsOf(ledger)), ...context.req.valid("json") };
    await getSql()`insert into bill_approval_settings (ledger_id, bill_approval, payment_approval)
      values (${ledger}, ${next.billApproval}, ${next.paymentApproval})
      on conflict (ledger_id) do update set bill_approval = excluded.bill_approval, payment_approval = excluded.payment_approval`;
    return context.json(await approvalsOf(context), 200);
  });

  app.openapi(approveRoute, async (context) => {
    if (!(await isOwner(context))) return context.json({ error: "Only the company owner can approve bills." }, 403);
    const { billId } = context.req.valid("param");
    const { step } = context.req.valid("json");
    const ledger = await ledgerId(context);
    const sql = getSql();
    const rows = (await sql`select bill_approved_at from bills where id = ${billId} and ledger_id = ${ledger}`) as { bill_approved_at: Date | null }[];
    if (rows.length === 0) return context.json({ error: `No bill '${billId}' for this company` }, 404);
    if (step === "payment" && (await settingsOf(ledger)).billApproval && !rows[0]!.bill_approved_at) {
      return context.json({ error: "Approve the bill before approving its payment." }, 409);
    }
    if (step === "bill") await sql`update bills set bill_approved_by = ${getUserId(context)}, bill_approved_at = now() where id = ${billId}`;
    else await sql`update bills set payment_approved_by = ${getUserId(context)}, payment_approved_at = now() where id = ${billId}`;
    return context.json(await approvalsOf(context), 200);
  });
}
