import { describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

describe("Account numbers", () => {
  test("can be changed, stay unique, and can carry the sub-accounts with them", async () => {
    const app = createApp();
    if (!(await localSupabaseStackIsReachable())) return;
    const user = await createConfirmedUser(`numbers-${crypto.randomUUID()}@example.com`, "password123!");
    const call = async <T>(method: string, url: string, body?: unknown) => {
      const res = await app.request(url, { method, headers: { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: (await res.json()) as T };
    };
    const tenant = (await call<{ id: string }>("POST", "/api/tenants/bootstrap")).body;
    type Account = { id: string; code: string; name: string };
    try {
      const create = async (code: string, name: string) => (await call<Account>("POST", "/api/accounts", { code, name, category: "EXPENSE" })).body;
      const parent = await create("7000", "Travel costs");
      await create("7500", "Travel costs:Meals");
      await create("7100", "Travel costs:Air");
      await create("8001", "Other");

      expect((await call("PATCH", `/api/accounts/${parent.id}`, { code: "8001" })).status).toBe(409);
      const numbers = async () => Object.fromEntries((await call<Account[]>("GET", "/api/accounts")).body.map((a) => [a.name, a.code]));

      expect((await call("PATCH", `/api/accounts/${parent.id}`, { code: "7001" })).status).toBe(200);
      expect((await numbers())["Travel costs:Air"]).toBe("7100");

      // 8001 belongs to another account, so it is skipped.
      expect((await call("PATCH", `/api/accounts/${parent.id}`, { code: "8000", updateSubaccountNumbers: true })).status).toBe(200);
      const after = await numbers();
      expect([after["Travel costs"], after["Travel costs:Air"], after["Travel costs:Meals"]]).toEqual(["8000", "8002", "8003"]);

      await call("PATCH", `/api/accounts/${parent.id}`, { locked: true });
      expect((await call("PATCH", `/api/accounts/${parent.id}`, { code: "9000" })).status).toBe(409);
    } finally {
      await getSql()`delete from tenants where id = ${tenant.id}`.catch(() => {});
      await deleteUser(user.id);
    }
  });
});
