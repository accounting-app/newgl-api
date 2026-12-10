import { z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getTenantId, getUserEmail } from "@/http/context";
import { getSql } from "@/infra/postgres/client";
import { getEmailSender } from "@/infra/email/email-sender";

const MAX_SENDS_PER_DAY = 100;

const address = zod.string().trim().email().max(200);
const settingsSchema = zod.object({
  fromName: zod.string().trim().max(100),
  replyTo: zod.union([address, zod.literal("")]),
  signature: zod.string().max(1000)
});
const sendSchema = zod.object({
  kind: zod.enum(["INVOICE", "ESTIMATE", "SALES_RECEIPT", "STATEMENT", "PAYMENT_RECEIPT", "REPORT", "OTHER"]),
  relatedId: zod.string().max(100).optional(),
  to: zod.array(address).min(1).max(10),
  cc: zod.array(address).max(10).optional(),
  subject: zod.string().trim().min(1).max(200),
  message: zod.string().max(5000).default(""),
  /** The document itself as HTML (the same page the Print button makes). */
  html: zod.string().max(300_000).optional()
});

/** A Postgres text[] literal; every element is quoted, and the addresses were validated above. */
const pgTextArray = (values: string[]) => `{${values.map((v) => JSON.stringify(v)).join(",")}}`;

const escapeHtml = (value: string) => value.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const paragraphs = (value: string) => value.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("");

/** Mail clients ignore scripts and so should we: drop script tags, inline handlers and javascript: links from the document. */
export function cleanDocumentHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript:/gi, "");
}

/** The message and signature sit above the document; plain text is the fallback for mail clients without HTML. */
export function buildEmailBody(message: string, signature: string, documentHtml: string | undefined): { html: string; text: string } {
  const top = `<div style="font:14px/1.5 Arial,Helvetica,sans-serif;color:#111">${message ? paragraphs(message) : ""}${signature ? paragraphs(signature) : ""}</div>${documentHtml ? '<hr style="margin:24px 0;border:0;border-top:1px solid #ccc">' : ""}`;
  const clean = documentHtml ? cleanDocumentHtml(documentHtml) : "";
  const html = /<body[^>]*>/i.test(clean) ? clean.replace(/<body[^>]*>/i, (tag) => `${tag}${top}`) : `<!doctype html><html><body>${top}${clean}</body></html>`;
  return { html, text: [message, signature].filter(Boolean).join("\n\n") || "Please see the attached document." };
}

export function emailRoutes(app: OpenAPIHono): void {
  async function ledgerIdFor(tenantId: string, ledgerName: string): Promise<string | null> {
    const rows = await getSql()`select id from ledgers where tenant_id = ${tenantId} and name = ${ledgerName} limit 1`;
    return rows.length > 0 ? (rows[0] as { id: string }).id : null;
  }
  async function loadSettings(ledgerId: string) {
    const rows = await getSql()`select from_name, reply_to, signature from email_settings where ledger_id = ${ledgerId}`;
    const row = rows[0] as { from_name: string; reply_to: string; signature: string } | undefined;
    return { fromName: row?.from_name ?? "", replyTo: row?.reply_to ?? "", signature: row?.signature ?? "" };
  }

  app.get("/api/email/status", (context) => {
    const sender = getEmailSender();
    return context.json({ configured: sender.configured, fromAddress: sender.fromAddress }, 200);
  });

  app.get("/api/email/settings", async (context) => {
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json({ error: { message: "No active company for this request" } }, 404);
    return context.json(await loadSettings(ledgerId), 200);
  });

  app.put("/api/email/settings", async (context) => {
    const parsed = settingsSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) return context.json({ error: { message: parsed.error.issues.map((i) => i.message).join("; ") } }, 400);
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json({ error: { message: "No active company for this request" } }, 404);
    const { fromName, replyTo, signature } = parsed.data;
    await getSql()`
      insert into email_settings (ledger_id, from_name, reply_to, signature) values (${ledgerId}, ${fromName}, ${replyTo}, ${signature})
      on conflict (ledger_id) do update set from_name = excluded.from_name, reply_to = excluded.reply_to, signature = excluded.signature, updated_at = now()`;
    return context.json(parsed.data, 200);
  });

  app.get("/api/email/log", async (context) => {
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json([], 200);
    const rows = await getSql()`select id, kind, related_id, recipients, subject, status, error, created_at from email_log where ledger_id = ${ledgerId} order by created_at desc limit 200`;
    return context.json(
      rows.map((r: unknown) => {
        const row = r as { id: string; kind: string; related_id: string | null; recipients: string[]; subject: string; status: string; error: string | null; created_at: Date };
        return { id: row.id, kind: row.kind, relatedId: row.related_id ?? undefined, to: row.recipients, subject: row.subject, status: row.status, error: row.error ?? undefined, at: row.created_at.toISOString() };
      }),
      200
    );
  });

  app.post("/api/email/send", async (context) => {
    const parsed = sendSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) return context.json({ error: { message: parsed.error.issues.map((i) => i.message).join("; ") } }, 400);
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json({ error: { message: "No active company for this request" } }, 404);
    const input = parsed.data;
    const sentBy = getUserEmail(context) ?? "unknown";
    const sql = getSql();

    const [{ count }] = (await sql`select count(*)::int as count from email_log where ledger_id = ${ledgerId} and status = 'SENT' and created_at > now() - interval '1 day'`) as unknown as [{ count: number }];
    if (count >= MAX_SENDS_PER_DAY) return context.json({ error: { message: `Daily limit of ${MAX_SENDS_PER_DAY} emails reached. Try again tomorrow.` } }, 429);

    const settings = await loadSettings(ledgerId);
    const { html, text } = buildEmailBody(input.message, settings.signature, input.html);
    const sender = getEmailSender();
    const result = await sender.send({
      fromName: settings.fromName || "NewGL",
      to: input.to,
      cc: input.cc,
      replyTo: settings.replyTo || getUserEmail(context) || undefined,
      subject: input.subject,
      html,
      text
    });

    const status = result.ok ? "SENT" : sender.configured ? "FAILED" : "NOT_CONFIGURED";
    await sql`
      insert into email_log (ledger_id, kind, related_id, recipients, subject, status, provider_id, error, sent_by)
      values (${ledgerId}, ${input.kind}, ${input.relatedId ?? null}, ${pgTextArray([...input.to, ...(input.cc ?? [])])}::text[], ${input.subject}, ${status}, ${result.ok ? result.providerId : null}, ${result.ok ? null : result.error}, ${sentBy})`;

    if (!result.ok) return context.json({ error: { message: result.error } }, sender.configured ? 502 : 503);
    return context.json({ sent: true, to: input.to }, 200);
  });
}
