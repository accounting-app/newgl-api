import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { buildEmailBody, cleanDocumentHtml } from "../src/http/routes/email";
import { setEmailSenderForTests, type EmailSender, type OutgoingEmail } from "../src/infra/email/email-sender";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable, SUPABASE_URL, type TestUser } from "./helpers/supabase-test-auth";

describe("email body", () => {
  test("drops scripts and handlers, escapes the message, keeps the document", () => {
    const { html, text } = buildEmailBody("Hi <b>there</b>\n\nThanks", "Acme", '<!doctype html><html><body onload="x()"><script>alert(1)</script><p>Invoice</p></body></html>');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onload");
    expect(html).toContain("Hi &lt;b&gt;there&lt;/b&gt;");
    expect(html).toContain("<p>Invoice</p>");
    expect(html.indexOf("Hi &lt;")).toBeLessThan(html.indexOf("Invoice"));
    expect(text).toBe("Hi <b>there</b>\n\nThanks\n\nAcme");
    expect(cleanDocumentHtml('<a href="javascript:alert(1)">x</a>')).not.toContain("javascript:");
  });
});

describe("Email routes", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  const sent: OutgoingEmail[] = [];
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  const fake = (configured: boolean, fail = false): EmailSender => ({
    configured,
    fromAddress: configured ? "billing@example.test" : null,
    async send(email) {
      if (!configured) return { ok: false, error: "Email isn't set up on this server yet" };
      if (fail) return { ok: false, error: "provider said no" };
      sent.push(email);
      return { ok: true, providerId: "fake-1" };
    }
  });

  async function bootstrapUser(prefix: string): Promise<{ user: TestUser; headers: HeadersInit }> {
    const user = await createConfirmedUser(`${prefix}-${crypto.randomUUID()}@example.com`, "password123!");
    createdUserIds.push(user.id);
    const headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };
    const res = await app.request("/api/tenants/bootstrap", { method: "POST", headers });
    createdTenantIds.push(((await res.json()) as { id: string }).id);
    return { user, headers };
  }

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) {
      console.warn("Local Supabase/Postgres not reachable at " + SUPABASE_URL + " -- skipping email tests.");
      return;
    }
    app = createApp();
  });

  afterAll(async () => {
    setEmailSenderForTests(null);
    if (!reachable) return;
    for (const tenantId of createdTenantIds) await getSql()`delete from tenants where id = ${tenantId}`.catch(() => {});
    for (const userId of createdUserIds) await deleteUser(userId);
  });

  const send = (headers: HeadersInit, body: unknown) => app.request("/api/email/send", { method: "POST", headers, body: JSON.stringify(body) });
  const base = { kind: "INVOICE", to: ["customer@example.com"], subject: "Invoice 1001", message: "Thanks!", html: "<p>doc</p>" };

  test("sends with the company's name, reply-to and signature, and logs it", async () => {
    if (!reachable) return;
    setEmailSenderForTests(fake(true));
    const { user, headers } = await bootstrapUser("email-ok");
    expect((await app.request("/api/email/settings", { method: "PUT", headers, body: JSON.stringify({ fromName: "Acme Books", replyTo: "owner@acme.test", signature: "Acme team" }) })).status).toBe(200);
    expect((await app.request("/api/email/status", { headers })).status).toBe(200);

    const res = await send(headers, base);
    expect(res.status).toBe(200);
    const email = sent.at(-1)!;
    expect(email.fromName).toBe("Acme Books");
    expect(email.replyTo).toBe("owner@acme.test");
    expect(email.to).toEqual(["customer@example.com"]);
    expect(email.html).toContain("Acme team");
    expect(email.html).toContain("<p>doc</p>");

    const log = (await (await app.request("/api/email/log", { headers })).json()) as Array<{ status: string; subject: string }>;
    expect(log[0]).toMatchObject({ status: "SENT", subject: "Invoice 1001" });
    expect(user.id).toBeTruthy();
  });

  test("says so plainly when email is not set up, and when the provider fails", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("email-off");
    setEmailSenderForTests(fake(false));
    const off = await send(headers, base);
    expect(off.status).toBe(503);
    setEmailSenderForTests(fake(true, true));
    const failed = await send(headers, base);
    expect(failed.status).toBe(502);
    const log = (await (await app.request("/api/email/log", { headers })).json()) as Array<{ status: string }>;
    expect(log.map((l) => l.status).sort()).toEqual(["FAILED", "NOT_CONFIGURED"]);
  });

  test("rejects bad addresses and an empty subject", async () => {
    if (!reachable) return;
    setEmailSenderForTests(fake(true));
    const { headers } = await bootstrapUser("email-bad");
    expect((await send(headers, { ...base, to: ["nope"] })).status).toBe(400);
    expect((await send(headers, { ...base, subject: " " })).status).toBe(400);
    expect((await send(headers, { ...base, to: [] })).status).toBe(400);
  });

  test("a company's log is private to it", async () => {
    if (!reachable) return;
    setEmailSenderForTests(fake(true));
    const a = await bootstrapUser("email-a");
    const b = await bootstrapUser("email-b");
    await send(a.headers, base);
    expect(((await (await app.request("/api/email/log", { headers: b.headers })).json()) as unknown[]).length).toBe(0);
  });
});
