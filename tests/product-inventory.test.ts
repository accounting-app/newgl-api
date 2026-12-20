import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable, SUPABASE_URL } from "./helpers/supabase-test-auth";

type Item = { id: string; name: string; type: string; quantityOnHand?: number; reorderPoint?: number; parentId?: string; description?: string; salesPrice?: number; className?: string };

/** Inventory items (stock goes down with invoices), sub-items, clearing fields, the audit log. */
describe("Product inventory, sub-items and audit log", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  let userId = "";
  let tenantId = "";
  let headers: Record<string, string> = {};
  const json = { "Content-Type": "application/json" };

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) return console.warn("Local Supabase not reachable at " + SUPABASE_URL + " -- skipping inventory tests.");
    app = createApp();
    const user = await createConfirmedUser(`inventory-${crypto.randomUUID()}@example.com`, "password123!");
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

  const send = (method: string, path: string, body?: unknown) => app.request(path, { method, headers: { ...headers, ...json }, body: body === undefined ? undefined : JSON.stringify(body) });

  test("an inventory item counts stock, invoices reduce it, a count can be set, and it can become non-inventory", async () => {
    if (!reachable) return;
    const created = (await (await send("POST", "/api/products-services", { name: "Bolt", type: "INVENTORY", salesPrice: 2, quantityOnHand: 10, reorderPoint: 3, className: "Hardware" })).json()) as Item;
    expect(created.type).toBe("INVENTORY");
    expect(created.quantityOnHand).toBe(10);
    expect(created.reorderPoint).toBe(3);
    expect(created.className).toBe("Hardware");

    const customer = (await (await send("POST", "/api/customers", { name: "Acme" })).json()) as { id: string };
    const invoice = await send("POST", "/api/invoices", { customerId: customer.id, invoiceDate: "2026-12-01", dueDate: "2026-12-31", lines: [{ productServiceId: created.id, qty: 4, rate: 2, amount: 8 }] });
    expect(invoice.status).toBe(200);
    const after = ((await (await send("GET", "/api/products-services")).json()) as Item[]).find((i) => i.id === created.id)!;
    expect(after.quantityOnHand).toBe(6);

    // A voided invoice puts the stock back and can't be edited or voided twice.
    const invoiceBody = (await invoice.json()) as { id: string };
    const voided = await send("POST", `/api/invoices/${invoiceBody.id}/void`);
    expect(voided.status).toBe(200);
    expect(((await voided.json()) as { status: string }).status).toBe("VOID");
    expect((await send("POST", `/api/invoices/${invoiceBody.id}/void`)).status).toBe(409);
    expect((await send("PATCH", `/api/invoices/${invoiceBody.id}`, { memo: "x" })).status).toBe(409);
    const back = ((await (await send("GET", "/api/products-services")).json()) as Item[]).find((i) => i.id === created.id)!;
    expect(back.quantityOnHand).toBe(10);

    const counted = (await (await send("POST", `/api/products-services/${created.id}/adjust-quantity`, { quantityOnHand: 20 })).json()) as Item;
    expect(counted.quantityOnHand).toBe(20);

    // Only one direction: inventory -> non-inventory.
    const plain = (await (await send("POST", "/api/products-services", { name: "Setup", type: "SERVICE" })).json()) as Item;
    expect((await send("PATCH", `/api/products-services/${plain.id}`, { type: "INVENTORY" })).status).toBe(400);
    expect((await send("POST", `/api/products-services/${plain.id}/adjust-quantity`, { quantityOnHand: 1 })).status).toBe(400);
    const converted = (await (await send("PATCH", `/api/products-services/${created.id}`, { type: "PRODUCT" })).json()) as Item;
    expect(converted.type).toBe("PRODUCT");
    expect(converted.quantityOnHand).toBeUndefined();
  });

  test("sub-items, and fields that can be cleared", async () => {
    if (!reachable) return;
    const parent = (await (await send("POST", "/api/products-services", { name: "Shirt", type: "PRODUCT", description: "A shirt", salesPrice: 20 })).json()) as Item;
    const child = (await (await send("POST", "/api/products-services", { name: "Shirt-L", type: "PRODUCT", parentId: parent.id })).json()) as Item;
    expect(child.parentId).toBe(parent.id);
    expect((await send("POST", "/api/products-services", { name: "Bad", type: "PRODUCT", parentId: child.id })).status).toBe(400);
    expect((await send("PATCH", `/api/products-services/${parent.id}`, { parentId: child.id })).status).toBe(400);
    expect((await send("PATCH", `/api/products-services/${child.id}`, { parentId: child.id })).status).toBe(400);

    const cleared = (await (await send("PATCH", `/api/products-services/${parent.id}`, { description: null, salesPrice: null })).json()) as Item;
    expect(cleared.description).toBeUndefined();
    expect(cleared.salesPrice).toBeUndefined();
  });

  test("the audit log records changes and survives deleting the item", async () => {
    if (!reachable) return;
    const item = (await (await send("POST", "/api/products-services", { name: "Widget", type: "PRODUCT", salesPrice: 5 })).json()) as Item;
    await send("PATCH", `/api/products-services/${item.id}`, { salesPrice: 7, sku: "W-1" });
    await send("DELETE", `/api/products-services/${item.id}`);
    const log = (await (await send("GET", `/api/products-services/${item.id}/audit-log`)).json()) as Array<{ action: string; changes: Array<{ field: string; from: unknown; to: unknown }> }>;
    expect(log.map((e) => e.action)).toEqual(["DELETED", "UPDATED", "CREATED"]);
    const update = log.find((e) => e.action === "UPDATED")!;
    expect(update.changes).toContainEqual({ field: "Sales price", from: 5, to: 7 });
    expect(update.changes).toContainEqual({ field: "SKU", from: null, to: "W-1" });
  });
});
