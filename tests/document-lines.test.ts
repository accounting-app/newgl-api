import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

describe("Invoices and estimates with lines and sales tax", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  let userId = "";
  let tenantId = "";
  let headers: Record<string, string>;

  const send = async <T>(method: string, url: string, body?: unknown) => {
    const res = await app.request(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: (res.status === 204 ? undefined : await res.json()) as T };
  };
  type Account = { id: string; name: string; currentBalance: number };
  const balance = async (name: string) => (await send<Account[]>("GET", "/api/accounts")).body.find((a) => a.name === name)?.currentBalance;

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) return;
    app = createApp();
    const user = await createConfirmedUser(`lines-${crypto.randomUUID()}@example.com`, "password123!");
    userId = user.id;
    headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };
    tenantId = (await send<{ id: string }>("POST", "/api/tenants/bootstrap")).body.id;
  });
  afterAll(async () => {
    if (!reachable) return;
    if (tenantId) await getSql()`delete from tenants where id = ${tenantId}`.catch(() => {});
    if (userId) await deleteUser(userId);
  });

  test("lines post to each item's income account and tax to Sales Tax Payable", async () => {
    if (!reachable) return;
    const customer = (await send<{ id: string }>("POST", "/api/customers", { name: "Acme" })).body;
    const service = (await send<{ id: string }>("POST", "/api/products-services", { name: "Design", type: "SERVICE" })).body;
    const product = (await send<{ id: string }>("POST", "/api/products-services", { name: "Widget", type: "PRODUCT" })).body;

    const created = await send<{ id: string; amount: number; taxAmount: number; lines: unknown[] }>("POST", "/api/invoices", {
      customerId: customer.id,
      invoiceDate: "2026-12-01",
      dueDate: "2026-12-31",
      taxRate: 7,
      lines: [
        { productServiceId: service.id, qty: 2, rate: 50, amount: 100 },
        { productServiceId: product.id, amount: 40, taxable: true }
      ]
    });
    expect(created.status).toBe(200);
    expect(created.body.taxAmount).toBe(2.8);
    expect(created.body.amount).toBe(142.8);
    expect(created.body.lines).toHaveLength(2);
    expect(await balance("Accounts Receivable")).toBe(142.8);
    expect(await balance("Services")).toBe(100);
    expect(await balance("Sales of Product Income")).toBe(40);
    expect(await balance("Sales Tax Payable")).toBe(2.8);

    // New lines repost the entry.
    const updated = await send<{ amount: number; taxAmount: number }>("PATCH", `/api/invoices/${created.body.id}`, {
      lines: [{ productServiceId: service.id, amount: 60, taxable: true }]
    });
    expect(updated.body.amount).toBe(64.2);
    expect(await balance("Accounts Receivable")).toBe(64.2);
    expect(await balance("Sales of Product Income")).toBe(0);
  });

  test("estimates keep their lines and total, and need an amount or a line", async () => {
    if (!reachable) return;
    const customer = (await send<{ id: string }>("POST", "/api/customers", { name: "Bravo" })).body;
    const estimate = await send<{ amount: number; taxAmount: number }>("POST", "/api/estimates", {
      customerId: customer.id,
      estimateDate: "2026-12-01",
      taxRate: 10,
      lines: [{ description: "Work", amount: 30, taxable: true }]
    });
    expect(estimate.body.amount).toBe(33);
    expect(estimate.body.taxAmount).toBe(3);
    const empty = await send("POST", "/api/estimates", { customerId: customer.id, estimateDate: "2026-12-01" });
    expect(empty.status).toBe(400);
  });
});
