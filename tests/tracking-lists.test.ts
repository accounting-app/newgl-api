import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable, SUPABASE_URL } from "./helpers/supabase-test-auth";

/** Classes and locations: create, nesting, rename (children follow), deactivate, delete. */
describe("Tracking list routes", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  let userId = "";
  let tenantId = "";
  let headers: Record<string, string> = {};
  const json = { "Content-Type": "application/json" };

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) return console.warn("Local Supabase not reachable at " + SUPABASE_URL + " -- skipping tracking list tests.");
    app = createApp();
    const user = await createConfirmedUser(`tracking-${crypto.randomUUID()}@example.com`, "password123!");
    userId = user.id;
    headers = { Authorization: `Bearer ${user.accessToken}` };
    const res = await app.request("/api/tenants/bootstrap", { method: "POST", headers });
    tenantId = ((await res.json()) as { id: string }).id;
  });

  afterAll(async () => {
    if (!reachable) return;
    await getSql()`delete from tenants where id = ${tenantId}`;
    await deleteUser(userId);
  });

  const send = (method: string, path: string, body?: unknown) => app.request(path, { method, headers: { ...headers, ...json }, ...(body ? { body: JSON.stringify(body) } : {}) });

  test("classes and locations are separate lists; names nest, rename, deactivate, delete", async () => {
    if (!reachable) return;
    const sales = (await (await send("POST", "/api/tracking-lists/class", { name: "Sales" })).json()) as { id: string };
    expect((await send("POST", "/api/tracking-lists/class", { name: "sales" })).status).toBe(409);
    expect((await send("POST", "/api/tracking-lists/class", { name: "Nope:East" })).status).toBe(400);
    expect((await send("POST", "/api/tracking-lists/class", { name: "Sales:East" })).status).toBe(200);
    expect((await send("POST", "/api/tracking-lists/location", { name: "Sales" })).status).toBe(200);

    const renamed = await send("PATCH", `/api/tracking-lists/class/${sales.id}`, { name: "Retail" });
    expect(renamed.status).toBe(200);
    const classes = (await (await send("GET", "/api/tracking-lists/class")).json()) as Array<{ name: string; active: boolean }>;
    expect(classes.map((c) => c.name)).toEqual(["Retail", "Retail:East"]);
    expect(((await (await send("GET", "/api/tracking-lists/location")).json()) as unknown[]).length).toBe(1);

    expect((await send("PATCH", `/api/tracking-lists/class/${sales.id}`, { name: "Retail:East:X" })).status).toBe(400);
    const off = (await (await send("PATCH", `/api/tracking-lists/class/${sales.id}`, { active: false })).json()) as { active: boolean };
    expect(off.active).toBe(false);

    expect((await send("DELETE", `/api/tracking-lists/class/${sales.id}`)).status).toBe(409);
    const east = classes.find((c) => c.name === "Retail:East");
    const eastId = ((await (await send("GET", "/api/tracking-lists/class")).json()) as Array<{ id: string; name: string }>).find((c) => c.name === east?.name)!.id;
    expect((await send("DELETE", `/api/tracking-lists/class/${eastId}`)).status).toBe(204);
    expect((await send("DELETE", `/api/tracking-lists/class/${sales.id}`)).status).toBe(204);
  });
});
