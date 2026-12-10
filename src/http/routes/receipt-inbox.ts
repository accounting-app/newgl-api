import { randomBytes, timingSafeEqual } from "node:crypto";
import { z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";

import { getLedgerName, getTenantId } from "@/http/context";
import { getSql } from "@/infra/postgres/client";
import { uploadReceiptObject } from "@/infra/supabase-storage/client";
import { createId } from "@/shared/utils/id";

// Read at call time so tests and secret changes need no restart.
const inboxDomain = () => process.env.RECEIPTS_INBOX_DOMAIN;
const inboundSecret = () => process.env.INBOUND_EMAIL_SECRET;

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES_PER_MESSAGE = 10;
// A receipt is a photo or a PDF. Signature images and calendar files that ride along in a message are not.
const ALLOWED_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "image/gif"]);
const TOKEN_PATTERN = /receipts\+([a-z0-9]{16,64})@/i;

const newToken = () => randomBytes(12).toString("hex");
const safeName = (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, "_") || "receipt";
const sameSecret = (given: string, expected: string) => given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));

export function receiptInboxRoutes(app: OpenAPIHono): void {
  async function ledgerIdFor(context: Context): Promise<string | null> {
    const rows = await getSql()`select id from ledgers where tenant_id = ${getTenantId(context)} and name = ${getLedgerName(context)} limit 1`;
    return rows.length > 0 ? (rows[0] as { id: string }).id : null;
  }
  const view = (token: string, enabled: boolean) => ({ configured: Boolean(inboxDomain() && inboundSecret()), address: inboxDomain() ? `receipts+${token}@${inboxDomain()}` : undefined, enabled });

  async function inboxFor(ledgerId: string): Promise<{ token: string; enabled: boolean }> {
    const sql = getSql();
    const found = await sql`select token, enabled from receipt_inboxes where ledger_id = ${ledgerId}`;
    if (found.length > 0) return found[0] as { token: string; enabled: boolean };
    const rows = await sql`insert into receipt_inboxes (ledger_id, token) values (${ledgerId}, ${newToken()}) on conflict (ledger_id) do update set ledger_id = excluded.ledger_id returning token, enabled`;
    return rows[0] as { token: string; enabled: boolean };
  }

  app.get("/api/receipts-inbox", async (context) => {
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return context.json({ error: { message: "No active company for this request" } }, 404);
    const inbox = await inboxFor(ledgerId);
    return context.json(view(inbox.token, inbox.enabled), 200);
  });

  app.put("/api/receipts-inbox", async (context) => {
    const body = zod.object({ enabled: zod.boolean().optional(), regenerate: zod.boolean().optional() }).safeParse(await context.req.json().catch(() => null));
    if (!body.success) return context.json({ error: { message: "Invalid request" } }, 400);
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return context.json({ error: { message: "No active company for this request" } }, 404);
    await inboxFor(ledgerId);
    const sql = getSql();
    if (body.data.enabled !== undefined) await sql`update receipt_inboxes set enabled = ${body.data.enabled} where ledger_id = ${ledgerId}`;
    // A new address ends the old one: use it if the address was shared too widely.
    if (body.data.regenerate) await sql`update receipt_inboxes set token = ${newToken()} where ledger_id = ${ledgerId}`;
    const inbox = await inboxFor(ledgerId);
    return context.json(view(inbox.token, inbox.enabled), 200);
  });

  // Called by the inbound mail service (SendGrid Inbound Parse, Mailgun routes and similar post a multipart form with the
  // message fields and attachments). No login: it is protected by INBOUND_EMAIL_SECRET, and the company comes from the address.
  app.post("/api/webhooks/inbound-email", async (context) => {
    const expected = inboundSecret();
    const given = context.req.query("secret") ?? context.req.header("x-inbound-secret") ?? "";
    if (!expected || !sameSecret(given, expected)) return context.json({ error: { message: "Not allowed" } }, 401);

    const form = await context.req.parseBody({ all: true }).catch(() => null);
    if (!form) return context.json({ error: { message: "Expected a multipart message" } }, 400);

    const addressText = ["to", "recipient", "envelope", "headers"].map((key) => (typeof form[key] === "string" ? (form[key] as string) : "")).join("\n");
    const token = TOKEN_PATTERN.exec(addressText)?.[1]?.toLowerCase();
    if (!token) return context.json({ saved: 0, reason: "no receipts address on this message" }, 200);

    const sql = getSql();
    const inbox = (await sql`select ledger_id, enabled from receipt_inboxes where token = ${token}`) as unknown as Array<{ ledger_id: string; enabled: boolean }>;
    // Same answer for an unknown or switched-off address, so the response never reveals which addresses exist.
    if (inbox.length === 0 || !inbox[0]!.enabled) return context.json({ saved: 0, reason: "address not accepting receipts" }, 200);
    const ledgerId = inbox[0]!.ledger_id;

    const from = typeof form.from === "string" ? form.from.slice(0, 200) : "";
    const subject = typeof form.subject === "string" ? form.subject.slice(0, 200) : "";
    const files: File[] = Object.values(form).flatMap((value) => (Array.isArray(value) ? value : [value])).filter((value): value is File => value instanceof File);
    let saved = 0;
    const skipped: string[] = [];
    for (const file of files) {
      if (saved >= MAX_FILES_PER_MESSAGE) { skipped.push(`${file.name}: too many files in one message`); continue; }
      const type = (file.type || "").toLowerCase();
      if (!ALLOWED_TYPES.has(type)) { skipped.push(`${file.name}: not a PDF or image`); continue; }
      if (file.size === 0 || file.size > MAX_FILE_BYTES) { skipped.push(`${file.name}: empty or over 20MB`); continue; }
      const id = createId();
      const path = `${ledgerId}/${id}-${safeName(file.name)}`;
      await uploadReceiptObject(path, await file.arrayBuffer(), type);
      await sql`
        insert into receipts (id, ledger_id, storage_path, file_name, file_size_bytes, content_type, note, zone)
        values (${id}, ${ledgerId}, ${path}, ${file.name || "receipt"}, ${file.size}, ${type}, ${`Emailed by ${from || "unknown sender"}${subject ? `: ${subject}` : ""}`}, 'receipts')`;
      saved += 1;
    }
    return context.json({ saved, skipped }, 200);
  });
}
