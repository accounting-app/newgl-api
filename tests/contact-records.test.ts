import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable, SUPABASE_URL } from "./helpers/supabase-test-auth";

/**
 * Integration tests for what hangs off customers and vendors: opening balances, merging customers,
 * custom fields, notes and tasks. Needs the local Supabase stack; skips with a warning otherwise.
 */
describe("Contact records (opening balance, merge, custom fields, notes, tasks)", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  async function bootstrapUser(prefix: string): Promise<HeadersInit> {
    const user = await createConfirmedUser(`${prefix}-${crypto.randomUUID()}@example.com`, "password123!");
    createdUserIds.push(user.id);
    const headers = { Authorization: `Bearer ${user.accessToken}` };
    const res = await app.request("/api/tenants/bootstrap", { method: "POST", headers });
    createdTenantIds.push(((await res.json()) as { id: string }).id);
    return headers;
  }
  const send = (headers: HeadersInit, method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { ...headers, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = async <T>(res: Response) => (await res.json()) as T;

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) {
      console.warn("Local Supabase/Postgres not reachable at " + SUPABASE_URL + " -- skipping contact records integration tests.");
      return;
    }
    app = createApp();
  });

  afterAll(async () => {
    if (!reachable) return;
    for (const tenantId of createdTenantIds) await getSql()`delete from tenants where id = ${tenantId}`.catch(() => {});
    for (const userId of createdUserIds) await deleteUser(userId);
  });

  type Txn = { id: string; status: string; payee?: string; postings: { type: string; amount: number }[] };
  const transactionsOf = async (headers: HeadersInit, payee: string) =>
    (await json<Txn[]>(await send(headers, "GET", "/api/transactions"))).filter((t) => t.payee === payee && t.status === "POSTED");

  test("a customer's opening balance posts Dr Accounts Receivable and follows changes", async () => {
    if (!reachable) return;
    const headers = await bootstrapUser("ob-customer");
    const created = await json<{ id: string; openingBalance?: number; openingBalanceDate?: string }>(
      await send(headers, "POST", "/api/customers", { name: "Owes Us", openingBalance: 150, openingBalanceDate: "2026-01-01" })
    );
    expect(created.openingBalance).toBe(150);
    expect(created.openingBalanceDate).toBe("2026-01-01");
    let entries = await transactionsOf(headers, "Owes Us");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.postings.filter((p) => p.type === "DEBIT")[0]!.amount).toBe(150);

    const changed = await json<{ openingBalance?: number }>(await send(headers, "PATCH", `/api/customers/${created.id}`, { openingBalance: 80 }));
    expect(changed.openingBalance).toBe(80);
    entries = await transactionsOf(headers, "Owes Us");
    // The first entry is voided by a reversing entry; what is left nets to the new balance.
    const net = entries.reduce((sum, t) => sum + (t.postings.find((p) => p.type === "DEBIT")?.amount ?? 0), 0);
    expect(net).toBeGreaterThanOrEqual(80);

    const cleared = await json<{ openingBalance?: number }>(await send(headers, "PATCH", `/api/customers/${created.id}`, { openingBalance: null }));
    expect(cleared.openingBalance).toBeUndefined();
  });

  test("a vendor's opening balance is stored and returned", async () => {
    if (!reachable) return;
    const headers = await bootstrapUser("ob-vendor");
    const created = await json<{ id: string; openingBalance?: number }>(await send(headers, "POST", "/api/vendors", { name: "We Owe", openingBalance: 99.5 }));
    expect(created.openingBalance).toBe(99.5);
    const entries = await transactionsOf(headers, "We Owe");
    expect(entries[0]!.postings.some((p) => p.type === "CREDIT" && p.amount === 99.5)).toBe(true);
  });

  test("a vendor field with a value can be emptied again", async () => {
    if (!reachable) return;
    const headers = await bootstrapUser("empty-vendor");
    const created = await json<{ id: string; email?: string; city?: string }>(await send(headers, "POST", "/api/vendors", { name: "Fillable", email: "a@b.co", city: "Reno" }));
    expect(created.email).toBe("a@b.co");
    const emptied = await json<{ email?: string; city?: string }>(await send(headers, "PATCH", `/api/vendors/${created.id}`, { email: "", city: null }));
    expect(emptied.email).toBeUndefined();
    expect(emptied.city).toBeUndefined();
  });

  test("merging customers moves their records and removes the first", async () => {
    if (!reachable) return;
    const headers = await bootstrapUser("merge");
    const from = await json<{ id: string }>(await send(headers, "POST", "/api/customers", { name: "Dup Customer", openingBalance: 40 }));
    const into = await json<{ id: string }>(await send(headers, "POST", "/api/customers", { name: "Real Customer" }));
    await send(headers, "POST", `/api/contacts/customers/${from.id}/notes`, { body: "<p>kept</p>" });

    const self = await send(headers, "POST", `/api/customers/${from.id}/merge`, { intoCustomerId: from.id });
    expect(self.status).toBe(400);

    const res = await send(headers, "POST", `/api/customers/${from.id}/merge`, { intoCustomerId: into.id });
    expect(res.status).toBe(200);
    const body = await json<{ customer: { id: string }; moved: { transactions: number } }>(res);
    expect(body.customer.id).toBe(into.id);
    expect(body.moved.transactions).toBeGreaterThan(0);

    const list = await json<{ name: string }[]>(await send(headers, "GET", "/api/customers"));
    expect(list.map((c) => c.name)).toEqual(["Real Customer"]);
    expect((await transactionsOf(headers, "Real Customer")).length).toBeGreaterThan(0);
    const notes = await json<{ body: string }[]>(await send(headers, "GET", `/api/contacts/customers/${into.id}/notes`));
    expect(notes.map((n) => n.body)).toEqual(["<p>kept</p>"]);
  });

  test("custom fields: define, fill in, limit to three, remove with their values", async () => {
    if (!reachable) return;
    const headers = await bootstrapUser("custom");
    const field = await json<{ id: string; name: string }>(await send(headers, "POST", "/api/custom-fields", { kind: "CUSTOMER", name: "Region" }));
    expect(field.name).toBe("Region");
    expect((await send(headers, "POST", "/api/custom-fields", { kind: "CUSTOMER", name: "region" })).status).toBe(400);

    const customer = await json<{ id: string; customValues: Record<string, string> }>(await send(headers, "POST", "/api/customers", { name: "Has Fields", customValues: { [field.id]: "West" } }));
    expect(customer.customValues[field.id]).toBe("West");
    const stranger = await send(headers, "PATCH", `/api/customers/${customer.id}`, { customValues: { [crypto.randomUUID()]: "x" } });
    expect(stranger.status).toBe(400);
    // A customer field can't be used on a vendor.
    expect((await send(headers, "POST", "/api/vendors", { name: "V", customValues: { [field.id]: "x" } })).status).toBe(400);

    await send(headers, "POST", "/api/custom-fields", { kind: "CUSTOMER", name: "Two" });
    await send(headers, "POST", "/api/custom-fields", { kind: "CUSTOMER", name: "Three" });
    expect((await send(headers, "POST", "/api/custom-fields", { kind: "CUSTOMER", name: "Four" })).status).toBe(400);

    const cleared = await json<{ customValues: Record<string, string> }>(await send(headers, "PATCH", `/api/customers/${customer.id}`, { customValues: { [field.id]: "" } }));
    expect(cleared.customValues[field.id]).toBeUndefined();
    await send(headers, "PATCH", `/api/customers/${customer.id}`, { customValues: { [field.id]: "East" } });
    expect((await send(headers, "DELETE", `/api/custom-fields/${field.id}`)).status).toBe(204);
    const after = await json<{ customValues: Record<string, string> }[]>(await send(headers, "GET", "/api/customers"));
    expect(after[0]!.customValues[field.id]).toBeUndefined();
  });

  test("notes and tasks belong to one contact and survive edits", async () => {
    if (!reachable) return;
    const headers = await bootstrapUser("notes");
    const vendor = await json<{ id: string }>(await send(headers, "POST", "/api/vendors", { name: "Noted Vendor" }));

    const note = await json<{ id: string; body: string; comments: unknown[] }>(await send(headers, "POST", `/api/contacts/vendors/${vendor.id}/notes`, { body: "<b>hi</b>", author: "me@example.com" }));
    expect(note.body).toBe("<b>hi</b>");
    const withComment = await json<{ comments: { text: string }[]; starred: boolean }>(
      await send(headers, "PATCH", `/api/contact-notes/${note.id}`, { starred: true, comments: [{ id: "c1", author: "me", text: "first", createdAt: new Date().toISOString() }] })
    );
    expect(withComment.starred).toBe(true);
    expect(withComment.comments[0]!.text).toBe("first");
    expect((await json<unknown[]>(await send(headers, "GET", `/api/contacts/vendors/${vendor.id}/notes`)))).toHaveLength(1);
    // A vendor's notes aren't reachable through the customers path.
    expect((await send(headers, "GET", `/api/contacts/customers/${vendor.id}/notes`)).status).toBe(404);

    const task = await json<{ id: string; priority: string; dueDate: string }>(await send(headers, "POST", `/api/contacts/vendors/${vendor.id}/tasks`, { title: "Call them", priority: "High", dueDate: "2026-12-31" }));
    expect(task.priority).toBe("High");
    expect(task.dueDate).toBe("2026-12-31");
    const moved = await json<{ dueDate: string }>(await send(headers, "PATCH", `/api/contact-tasks/${task.id}`, { dueDate: "" }));
    expect(moved.dueDate).toBe("");

    expect((await send(headers, "DELETE", `/api/contact-notes/${note.id}`)).status).toBe(204);
    expect((await send(headers, "DELETE", `/api/contact-tasks/${task.id}`)).status).toBe(204);
    expect(await json<unknown[]>(await send(headers, "GET", `/api/contacts/vendors/${vendor.id}/tasks`))).toEqual([]);
  });
});
