import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createTestApp, jsonHeaders, readJson } from "./helpers/create-test-app";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable, SUPABASE_URL } from "./helpers/supabase-test-auth";

type Acct = { id: string; name: string; category?: string; currentBalance?: number; locked?: boolean; sortOrder?: number; description?: string; subtype?: string };

describe("Chart of accounts edit mode: lock, move, description", () => {
  let app: Awaited<ReturnType<typeof createTestApp>>["app"];
  let services: Awaited<ReturnType<typeof createTestApp>>["services"];
  const create = async (code: string, name: string) => {
    const res = await app.request("/api/accounts", { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ code, name, category: "EXPENSE", currency: "USD" }) });
    expect(res.status).toBe(201);
    return readJson<Acct>(res);
  };
  const patch = (id: string, body: unknown) => app.request(`/api/accounts/${id}`, { method: "PATCH", headers: jsonHeaders(), body: JSON.stringify(body) });
  const reorder = (moves: unknown) => app.request("/api/accounts/reorder", { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ moves }) });

  beforeAll(async () => {
    ({ app, services } = await createTestApp());
  });

  test("a locked account can't be renamed, retyped or deleted until it is unlocked", async () => {
    const account = await create("7101", "Locked thing");
    expect((await patch(account.id, { locked: true })).status).toBe(200);
    expect((await patch(account.id, { name: "Renamed" })).status).toBe(409);
    expect((await patch(account.id, { subtype: "Travel" })).status).toBe(409);
    expect((await app.request(`/api/accounts/${account.id}`, { method: "DELETE" })).status).toBe(409);
    // Unlocking and renaming in the same call is allowed.
    const res = await patch(account.id, { locked: false, name: "Unlocked thing" });
    expect(res.status).toBe(200);
    expect((await readJson<Acct>(res)).name).toBe("Unlocked thing");
    expect((await app.request(`/api/accounts/${account.id}`, { method: "DELETE" })).status).toBe(204);
  });

  test("an account changes type inside its own group, sub-accounts follow, and the balance stays", async () => {
    const make = async (code: string, name: string, category: string, openingBalance = 0) => {
      const res = await app.request("/api/accounts", { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ code, name, category, currency: "USD", openingBalance }) });
      expect(res.status).toBe(201);
      return readJson<Acct>(res);
    };
    const parent = await make("7801", "Petty funds", "BANK", 100);
    const child = await make("7802", "Petty funds:Drawer", "BANK");
    const moved = await patch(parent.id, { category: "OTHER_CURRENT_ASSET" });
    expect(moved.status).toBe(200);
    const after = await readJson<Acct>(moved);
    expect(after.category).toBe("OTHER_CURRENT_ASSET");
    expect(after.currentBalance).toBe(100);
    const kid = await readJson<Acct>(await app.request(`/api/accounts/${child.id}`));
    expect(kid.category).toBe("OTHER_CURRENT_ASSET");
    // A sub-account can't change on its own, and no account leaves its group.
    expect((await patch(child.id, { category: "BANK" })).status).toBe(409);
    expect((await patch(parent.id, { category: "EXPENSE" })).status).toBe(409);
    expect((await patch(parent.id, { category: "ACCOUNTS_RECEIVABLE" })).status).toBe(409);
    // Locked accounts keep their type until unlocked.
    expect((await patch(parent.id, { locked: true })).status).toBe(200);
    expect((await patch(parent.id, { category: "BANK" })).status).toBe(409);
    expect((await patch(parent.id, { locked: false, category: "BANK" })).status).toBe(200);
    // An expense becomes an other expense, and back again.
    const expense = await create("7803", "Gift basket");
    expect((await readJson<Acct>(await patch(expense.id, { category: "OTHER_EXPENSE" }))).category).toBe("OTHER_EXPENSE");
  });

  test("reorder sets positions and renames a sub-account under a new parent, all at once", async () => {
    const parent = await create("7201", "Travel");
    const other = await create("7202", "Office");
    const child = await create("7203", "Travel:Airfare");
    const res = await reorder([
      { id: child.id, name: "Office:Airfare", sortOrder: 0 },
      { id: other.id, sortOrder: 1 },
      { id: parent.id, sortOrder: 2 }
    ]);
    expect(res.status).toBe(200);
    const accounts = await readJson<Acct[]>(await app.request("/api/accounts"));
    expect(accounts.find((a) => a.id === child.id)).toMatchObject({ name: "Office:Airfare", sortOrder: 0 });
    expect(accounts.find((a) => a.id === parent.id)?.sortOrder).toBe(2);
  });

  test("reorder refuses a duplicate name or a locked rename, and changes nothing", async () => {
    const a = await create("7301", "Dup A");
    const b = await create("7302", "Dup B");
    expect((await reorder([{ id: b.id, name: "Dup A", sortOrder: 5 }])).status).toBe(409);
    const unchanged = (await readJson<Acct[]>(await app.request("/api/accounts"))).find((x) => x.id === b.id);
    expect(unchanged?.name).toBe("Dup B");
    expect(unchanged?.sortOrder).toBeUndefined();

    await patch(a.id, { locked: true });
    expect((await reorder([{ id: a.id, name: "Dup A moved", sortOrder: 1 }])).status).toBe(409);
    // A locked account can still change position.
    expect((await reorder([{ id: a.id, sortOrder: 1 }])).status).toBe(200);
  });

  test("lock, position and description survive a reload from the ledger file", async () => {
    const account = await create("7401", "Saved flags");
    await patch(account.id, { locked: true, sortOrder: 7, description: "Used for flights" });
    const repository = (services as unknown as { accountService: { repository: { load(): Promise<void> } } }).accountService.repository;
    await repository.load();
    const reloaded = (await readJson<Acct[]>(await app.request("/api/accounts"))).find((x) => x.id === account.id);
    expect(reloaded).toMatchObject({ locked: true, sortOrder: 7, description: "Used for flights" });
  });
});

describe("Chart cleanup log routes", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  const userIds: string[] = [];
  const tenantIds: string[] = [];

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) {
      console.warn("Local Supabase/Postgres not reachable at " + SUPABASE_URL + " -- skipping chart cleanup log integration tests.");
      return;
    }
    app = createApp();
  });

  afterAll(async () => {
    if (!reachable) return;
    for (const id of tenantIds) await getSql()`delete from tenants where id = ${id}`.catch(() => {});
    for (const id of userIds) await deleteUser(id);
  });

  test("entries are saved for the company, newest first, and the days filter applies", async () => {
    if (!reachable) return;
    const user = await createConfirmedUser(`cleanup-${crypto.randomUUID()}@example.com`, "password123!");
    userIds.push(user.id);
    const headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };
    tenantIds.push(((await (await app.request("/api/tenants/bootstrap", { method: "POST", headers })).json()) as { id: string }).id);

    const add = (job: string, description: string) => app.request("/api/chart-cleanup-log", { method: "POST", headers, body: JSON.stringify({ job, description }) });
    expect((await add("Edit mode", "Renamed A to B")).status).toBe(201);
    expect((await add("Cleanup session", "Deleted C")).status).toBe(201);
    expect((await add("Nope", "x")).status).toBe(400);

    const list = (await (await app.request("/api/chart-cleanup-log", { headers })).json()) as Array<{ job: string; description: string; approvedBy: string }>;
    expect(list.map((e) => e.description)).toEqual(["Deleted C", "Renamed A to B"]);
    expect(list[0].approvedBy).toContain("@example.com");

    await getSql().unsafe(`update chart_cleanup_log set created_at = now() - interval '100 days' where description = 'Renamed A to B'`);
    const recent = (await (await app.request("/api/chart-cleanup-log?days=90", { headers })).json()) as unknown[];
    expect(recent).toHaveLength(1);
  });
});
