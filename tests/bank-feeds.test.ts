import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { setPlaidForTests, type PlaidClient, type SyncPage } from "../src/infra/plaid/plaid-client";
import { openSecret, sealSecret } from "../src/shared/utils/secret-box";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

const KEY = Buffer.alloc(32, 7).toString("base64");

test("secret box round-trips and rejects tampering", () => {
  const sealed = sealSecret("access-sandbox-123", KEY);
  expect(sealed).not.toContain("access-sandbox");
  expect(openSecret(sealed, KEY)).toBe("access-sandbox-123");
  expect(() => openSecret(sealed.slice(0, -4) + "AAAA", KEY)).toThrow();
  expect(() => sealSecret("x", "short")).toThrow();
});

describe("Bank feed routes (fake Plaid)", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  const userIds: string[] = [];
  const tenantIds: string[] = [];
  let pages: SyncPage[] = [];
  let removedItems = 0;

  const fake: PlaidClient = {
    configured: true,
    async createLinkToken() { return "link-sandbox-token"; },
    async exchangePublicToken() { return { accessToken: `access-${crypto.randomUUID()}`, itemId: `item-${crypto.randomUUID()}` }; },
    async getAccounts() { return [{ id: acctId, name: "Plaid Checking", mask: "0000", type: "depository", subtype: "checking", currentBalance: 1200.5, availableBalance: 1100 }]; },
    async getInstitutionName() { return "First Platypus Bank"; },
    async syncTransactions() { return pages.shift() ?? { added: [], modified: [], removed: [], nextCursor: "c-end", hasMore: false }; },
    async removeItem() { removedItems += 1; }
  };
  let acctId = "";

  async function user(prefix: string) {
    const u = await createConfirmedUser(`${prefix}-${crypto.randomUUID()}@example.com`, "password123!");
    userIds.push(u.id);
    const headers = { Authorization: `Bearer ${u.accessToken}`, "Content-Type": "application/json" };
    const res = await app.request("/api/tenants/bootstrap", { method: "POST", headers });
    tenantIds.push(((await res.json()) as { id: string }).id);
    return headers;
  }
  const json = async (res: Response) => (await res.json()) as any;

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) return;
    process.env.BANK_TOKEN_ENCRYPTION_KEY = KEY;
    setPlaidForTests(fake);
    app = createApp();
  });
  afterAll(async () => {
    setPlaidForTests(null);
    delete process.env.BANK_TOKEN_ENCRYPTION_KEY;
    if (!reachable) return;
    for (const id of tenantIds) await getSql()`delete from tenants where id = ${id}`.catch(() => {});
    for (const id of userIds) await deleteUser(id);
  });

  test("link, map, sync, deliver once, and isolate between companies", async () => {
    if (!reachable) return;
    acctId = `plaid-acct-${crypto.randomUUID()}`;
    const headers = await user("feed");
    expect((await json(await app.request("/api/bank-feeds/status", { headers }))).configured).toBe(true);
    expect((await json(await app.request("/api/bank-feeds/link-token", { method: "POST", headers }))).linkToken).toBe("link-sandbox-token");
    expect((await app.request("/api/bank-feeds/exchange", { method: "POST", headers, body: "{}" })).status).toBe(400);

    const ex = await json(await app.request("/api/bank-feeds/exchange", { method: "POST", headers, body: JSON.stringify({ publicToken: "public-sandbox-abcdef" }) }));
    expect(ex.institution).toBe("First Platypus Bank");
    const stored = await getSql()`select access_token_cipher from bank_links where id = ${ex.linkId}`;
    expect((stored[0] as { access_token_cipher: string }).access_token_cipher).not.toContain("access-");

    const status = await json(await app.request("/api/bank-feeds/status", { headers }));
    const linked = status.links[0].accounts[0];
    expect(linked).toMatchObject({ name: "Plaid Checking", balance: 1200.5 });

    pages = [{ added: [
      { id: "t1", accountId: acctId, date: "2026-12-01", name: "COFFEE SHOP", merchant: "Coffee Shop", amount: 4.5, pending: false },
      { id: "t2", accountId: acctId, date: "2026-12-02", name: "PAYROLL", merchant: null, amount: -900, pending: false },
      { id: "t3", accountId: acctId, date: "2026-12-03", name: "PENDING", merchant: null, amount: 9, pending: true }
    ], modified: [], removed: [], nextCursor: "c1", hasMore: false }];
    const sync = await json(await app.request("/api/bank-feeds/sync", { method: "POST", headers }));
    expect(sync).toMatchObject({ added: 2, removed: 0, problems: [] });
    // Not mapped to a books account yet: nothing is handed over.
    expect(await json(await app.request("/api/bank-feeds/lines", { headers }))).toHaveLength(0);

    const accounts = await json(await app.request("/api/accounts", { headers }));
    const bank = accounts.find((a: any) => a.category === "BANK");
    const expense = accounts.find((a: any) => a.category === "EXPENSE");
    expect((await app.request(`/api/bank-feeds/accounts/${linked.id}`, { method: "PUT", headers, body: JSON.stringify({ ledgerAccountId: expense.id }) })).status).toBe(400);
    expect((await app.request(`/api/bank-feeds/accounts/${linked.id}`, { method: "PUT", headers, body: JSON.stringify({ ledgerAccountId: bank.id }) })).status).toBe(200);

    const lines = await json(await app.request("/api/bank-feeds/lines", { headers }));
    expect(lines).toHaveLength(2);
    expect(lines.find((l: any) => l.description === "COFFEE SHOP")).toMatchObject({ accountId: bank.id, spent: 4.5, payee: "Coffee Shop" });
    expect(lines.find((l: any) => l.description === "PAYROLL")).toMatchObject({ received: 900 });

    // A repeated sync with the same line adds nothing; a removal hides an undelivered line.
    pages = [{ added: [{ id: "t1", accountId: acctId, date: "2026-12-01", name: "COFFEE SHOP", merchant: null, amount: 4.5, pending: false }], modified: [], removed: ["t2"], nextCursor: "c2", hasMore: false }];
    expect(await json(await app.request("/api/bank-feeds/sync", { method: "POST", headers }))).toMatchObject({ added: 0, removed: 1 });
    const left = await json(await app.request("/api/bank-feeds/lines", { headers }));
    expect(left).toHaveLength(1);
    expect((await json(await app.request("/api/bank-feeds/lines/ack", { method: "POST", headers, body: JSON.stringify({ ids: [left[0].id] }) }))).acknowledged).toBe(1);
    expect(await json(await app.request("/api/bank-feeds/lines", { headers }))).toHaveLength(0);

    // Another company sees none of this and cannot touch it.
    const other = await user("feed-other");
    expect((await json(await app.request("/api/bank-feeds/status", { headers: other }))).links).toHaveLength(0);
    expect((await app.request(`/api/bank-feeds/accounts/${linked.id}`, { method: "PUT", headers: other, body: JSON.stringify({ ledgerAccountId: null }) })).status).toBe(404);
    expect((await app.request(`/api/bank-feeds/links/${ex.linkId}`, { method: "DELETE", headers: other })).status).toBe(404);

    expect((await app.request(`/api/bank-feeds/links/${ex.linkId}`, { method: "DELETE", headers })).status).toBe(200);
    expect(removedItems).toBe(1);
    expect((await json(await app.request("/api/bank-feeds/status", { headers }))).links).toHaveLength(0);
  });
});
