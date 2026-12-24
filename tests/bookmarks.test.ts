import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable, SUPABASE_URL } from "./helpers/supabase-test-auth";

/** Bookmarks: add, rename, reorder, delete, only app paths, private to each user. Navigation preferences. */
describe("Bookmark routes", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  const users: { userId: string; tenantId: string; headers: Record<string, string> }[] = [];

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) return console.warn("Local Supabase not reachable at " + SUPABASE_URL + " -- skipping bookmark tests.");
    app = createApp();
    for (const name of ["a", "b"]) {
      const user = await createConfirmedUser(`bookmarks-${name}-${crypto.randomUUID()}@example.com`, "password123!");
      const headers = { Authorization: `Bearer ${user.accessToken}` };
      const res = await app.request("/api/tenants/bootstrap", { method: "POST", headers });
      users.push({ userId: user.id, tenantId: ((await res.json()) as { id: string }).id, headers });
    }
  });

  afterAll(async () => {
    for (const user of users) {
      await getSql()`delete from tenants where id = ${user.tenantId}`;
      await deleteUser(user.userId);
    }
  });

  const send = (who: number, method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { ...users[who].headers, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const paths = async (who: number) => ((await (await send(who, "GET", "/api/bookmarks")).json()) as { path: string }[]).map((b) => b.path);

  test("add, refuse duplicates and outside addresses, rename, reorder, delete, private per user", async () => {
    if (!reachable) return;
    const report = "/reports/profit-loss?accountingMethod=cash";
    const added = (await (await send(0, "POST", "/api/bookmarks", { label: "Cash P&L", path: report })).json()) as { id: string };
    expect((await send(0, "POST", "/api/bookmarks", { label: "Again", path: report })).status).toBe(409);
    for (const bad of ["https://example.com", "//example.com", "javascript:alert(1)", "/\\example.com", "/a\nb", "reports"]) {
      expect((await send(0, "POST", "/api/bookmarks", { label: "Bad", path: bad })).status).toBe(400);
    }
    expect((await send(0, "POST", "/api/bookmarks", { label: "  ", path: "/x" })).status).toBe(400);
    await send(0, "POST", "/api/bookmarks", { label: "Register", path: "/register" });
    expect(await paths(0)).toEqual([report, "/register"]);

    expect((await send(0, "PATCH", `/api/bookmarks/${added.id}`, { path: "/register" })).status).toBe(409);
    expect((await send(0, "PATCH", `/api/bookmarks/${added.id}`, { label: "Profit" })).status).toBe(200);

    expect((await send(0, "PUT", "/api/bookmarks", { items: [{ label: "R", path: "/register" }, { label: "P", path: report }] })).status).toBe(200);
    expect(await paths(0)).toEqual(["/register", report]);
    expect((await send(0, "PUT", "/api/bookmarks", { items: [{ label: "R", path: "/r" }, { label: "S", path: "/r" }] })).status).toBe(400);
    expect(await paths(0)).toEqual(["/register", report]);

    expect(await paths(1)).toEqual([]);
    const mine = (await (await send(0, "GET", "/api/bookmarks")).json()) as { id: string }[];
    expect((await send(1, "DELETE", `/api/bookmarks/${mine[0].id}`)).status).toBe(404);
    expect((await send(0, "DELETE", `/api/bookmarks/${mine[0].id}`)).status).toBe(204);
    expect(await paths(0)).toEqual([report]);
  });

  test("navigation preferences default, save and stay private", async () => {
    if (!reachable) return;
    expect(await (await send(0, "GET", "/api/nav-preferences")).json()).toEqual({ showLabels: true, apps: [] });
    const prefs = { showLabels: false, apps: [{ id: "customer-hub", visible: true }, { id: "accounting", visible: false }] };
    expect((await send(0, "PUT", "/api/nav-preferences", prefs)).status).toBe(200);
    expect(await (await send(0, "GET", "/api/nav-preferences")).json()).toEqual(prefs);
    expect(await (await send(1, "GET", "/api/nav-preferences")).json()).toEqual({ showLabels: true, apps: [] });
  });
});
