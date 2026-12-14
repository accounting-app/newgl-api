import { describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

describe("Per-company documents", () => {
  test("arrays, objects and numbers come back as they were saved, and only to their company", async () => {
    const app = createApp();
    if (!(await localSupabaseStackIsReachable())) return;
    const users = await Promise.all([1, 2].map(() => createConfirmedUser(`data-${crypto.randomUUID()}@example.com`, "password123!")));
    const as = (token: string) => (method: string, url: string, body?: unknown) =>
      app.request(url, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const [mine, theirs] = users.map((u) => as(u.accessToken));
    const tenants = await Promise.all([mine!, theirs!].map(async (call) => (await (await call("POST", "/api/tenants/bootstrap")).json()) as { id: string }));
    try {
      expect(await (await mine!("GET", "/api/company-data/saved-reports")).json()).toEqual({ value: null });
      for (const value of [[{ name: "a" }], { note: "x" }, 7]) {
        expect((await mine!("PUT", "/api/company-data/saved-reports", { value })).status).toBe(204);
        expect(await (await mine!("GET", "/api/company-data/saved-reports")).json()).toEqual({ value });
      }
      expect(await (await theirs!("GET", "/api/company-data/saved-reports")).json()).toEqual({ value: null });
      expect((await mine!("GET", "/api/company-data/NOT%20OK")).status).toBe(400);
    } finally {
      for (const tenant of tenants) await getSql()`delete from tenants where id = ${tenant.id}`.catch(() => {});
      for (const user of users) await deleteUser(user.id);
    }
  });
});
