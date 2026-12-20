import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable, SUPABASE_URL } from "./helpers/supabase-test-auth";

/** Product and service categories: create, sub-categories, rename (items follow), delete (items become uncategorized). */
describe("Product category routes", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  let userId = "";
  let tenantId = "";
  let headers: Record<string, string> = {};
  const json = { "Content-Type": "application/json" };

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) return console.warn("Local Supabase not reachable at " + SUPABASE_URL + " -- skipping product category tests.");
    app = createApp();
    const user = await createConfirmedUser(`categories-${crypto.randomUUID()}@example.com`, "password123!");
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

  const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { ...headers, ...json }, body: JSON.stringify(body) });

  test("creates, rejects duplicates and unknown parents, renames with items, deletes", async () => {
    if (!reachable) return;
    const food = await post("/api/product-categories", { name: "Food" });
    expect(food.status).toBe(200);
    const foodBody = (await food.json()) as { id: string; name: string };
    expect((await post("/api/product-categories", { name: "food" })).status).toBe(409);
    expect((await post("/api/product-categories", { name: "Drinks:Cold" })).status).toBe(400);
    expect((await post("/api/product-categories", { name: "Food:Snacks" })).status).toBe(200);

    await post("/api/products-services", { name: "Chips", type: "PRODUCT", category: "Food:Snacks" });
    const renamed = await app.request(`/api/product-categories/${foodBody.id}`, { method: "PATCH", headers: { ...headers, ...json }, body: JSON.stringify({ name: "Meals" }) });
    expect(renamed.status).toBe(200);
    const list = (await (await app.request("/api/product-categories", { headers })).json()) as Array<{ name: string }>;
    expect(list.map((c) => c.name)).toEqual(["Meals", "Meals:Snacks"]);
    const items = (await (await app.request("/api/products-services", { headers })).json()) as Array<{ name: string; category?: string }>;
    expect(items.find((i) => i.name === "Chips")?.category).toBe("Meals:Snacks");

    // Moving a category under itself or under an unknown parent is refused.
    const patch = (id: string, name: string) => app.request(`/api/product-categories/${id}`, { method: "PATCH", headers: { ...headers, ...json }, body: JSON.stringify({ name }) });
    expect((await patch(foodBody.id, "Meals:Inner")).status).toBe(400);
    expect((await patch(foodBody.id, "Nowhere:Meals")).status).toBe(400);

    // Deleting the parent: its sub-category moves up, items directly in it become uncategorized, items in the sub-category stay.
    await post("/api/products-services", { name: "Soup", type: "SERVICE", category: "Meals" });
    expect((await app.request(`/api/product-categories/${foodBody.id}`, { method: "DELETE", headers })).status).toBe(204);
    const left = (await (await app.request("/api/product-categories", { headers })).json()) as Array<{ name: string }>;
    expect(left.map((c) => c.name)).toEqual(["Snacks"]);
    const after = (await (await app.request("/api/products-services", { headers })).json()) as Array<{ name: string; category?: string }>;
    expect(after.find((i) => i.name === "Soup")?.category).toBeUndefined();
    expect(after.find((i) => i.name === "Chips")?.category).toBe("Snacks");
  });
});
