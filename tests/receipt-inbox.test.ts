import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

const SECRET = "inbound-test-secret";

describe("Email-in receipts", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  const userIds: string[] = [];
  const tenantIds: string[] = [];
  const json = async (res: Response) => (await res.json()) as any;

  async function user(prefix: string) {
    const u = await createConfirmedUser(`${prefix}-${crypto.randomUUID()}@example.com`, "password123!");
    userIds.push(u.id);
    const headers = { Authorization: `Bearer ${u.accessToken}`, "Content-Type": "application/json" };
    tenantIds.push(((await json(await app.request("/api/tenants/bootstrap", { method: "POST", headers }))) as { id: string }).id);
    return headers;
  }
  const mail = (to: string, files: Array<[string, string, string]>) => {
    const form = new FormData();
    form.set("to", to);
    form.set("from", "Sam <sam@example.com>");
    form.set("subject", "Lunch");
    files.forEach(([name, type, text], i) => form.set(`attachment-${i + 1}`, new File([text], name, { type })));
    return form;
  };
  const post = (form: FormData, secret = SECRET) => app.request(`/api/webhooks/inbound-email?secret=${secret}`, { method: "POST", body: form });

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) return;
    process.env.RECEIPTS_INBOX_DOMAIN = "inbox.example.test";
    process.env.INBOUND_EMAIL_SECRET = SECRET;
    app = createApp();
  });
  afterAll(async () => {
    delete process.env.RECEIPTS_INBOX_DOMAIN;
    delete process.env.INBOUND_EMAIL_SECRET;
    if (!reachable) return;
    for (const id of tenantIds) await getSql()`delete from tenants where id = ${id}`.catch(() => {});
    for (const id of userIds) await deleteUser(id);
  });

  test("address, delivery of PDFs and images, rejection of the rest, on/off and regenerate", async () => {
    if (!reachable) return;
    const headers = await user("inbox");
    const inbox = await json(await app.request("/api/receipts-inbox", { headers }));
    expect(inbox.configured).toBe(true);
    expect(inbox.address).toMatch(/^receipts\+[a-f0-9]{24}@inbox\.example\.test$/);

    expect((await post(mail(inbox.address, []), "wrong")).status).toBe(401);
    const ok = await json(await post(mail(`Receipts <${inbox.address}>`, [["lunch.pdf", "application/pdf", "%PDF-1"], ["logo.vcf", "text/vcard", "x"], ["pic.png", "image/png", "png"]])));
    expect(ok.saved).toBe(2);
    expect(ok.skipped).toHaveLength(1);
    const receipts = await json(await app.request("/api/receipts", { headers }));
    expect(receipts).toHaveLength(2);
    expect(receipts[0].note).toContain("sam@example.com");

    // Off: accepted by the server but nothing saved.
    await app.request("/api/receipts-inbox", { method: "PUT", headers, body: JSON.stringify({ enabled: false }) });
    expect((await json(await post(mail(inbox.address, [["a.pdf", "application/pdf", "x"]])))).saved).toBe(0);
    await app.request("/api/receipts-inbox", { method: "PUT", headers, body: JSON.stringify({ enabled: true }) });

    // A new address replaces the old one.
    const fresh = await json(await app.request("/api/receipts-inbox", { method: "PUT", headers, body: JSON.stringify({ regenerate: true }) }));
    expect(fresh.address).not.toBe(inbox.address);
    expect((await json(await post(mail(inbox.address, [["b.pdf", "application/pdf", "x"]])))).saved).toBe(0);
    expect((await json(await post(mail(fresh.address, [["b.pdf", "application/pdf", "x"]])))).saved).toBe(1);

    // Another company never sees these receipts.
    const other = await user("inbox-other");
    expect(await json(await app.request("/api/receipts", { headers: other }))).toHaveLength(0);
  });
});
