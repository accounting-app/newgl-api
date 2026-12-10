import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

describe("Products & Services default income account", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  let userId = "";
  let tenantId = "";

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (reachable) app = createApp();
  });
  afterAll(async () => {
    if (!reachable) return;
    if (tenantId) await getSql()`delete from tenants where id = ${tenantId}`.catch(() => {});
    if (userId) await deleteUser(userId);
  });

  test("a service defaults to Services and a product to Sales of Product Income", async () => {
    if (!reachable) return;
    const user = await createConfirmedUser(`income-${crypto.randomUUID()}@example.com`, "password123!");
    userId = user.id;
    const headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };
    tenantId = ((await (await app.request("/api/tenants/bootstrap", { method: "POST", headers })).json()) as { id: string }).id;
    const accounts = (await (await app.request("/api/accounts", { headers })).json()) as Array<{ id: string; name: string }>;
    const make = async (type: string) => ((await (await app.request("/api/products-services", { method: "POST", headers, body: JSON.stringify({ name: `Item ${type}`, type }) })).json()) as { incomeAccountId?: string }).incomeAccountId;
    expect(await make("SERVICE")).toBe(accounts.find((a) => a.name === "Services")!.id);
    expect(await make("PRODUCT")).toBe(accounts.find((a) => a.name === "Sales of Product Income")!.id);
  });
});
