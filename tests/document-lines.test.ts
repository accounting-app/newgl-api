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

describe("Journal entries applied to invoices", () => {
  test("an adjusting journal entry that credits receivables can close an open invoice", async () => {
    const app = createApp();
    if (!(await localSupabaseStackIsReachable())) return;
    const user = await createConfirmedUser(`adjust-${crypto.randomUUID()}@example.com`, "password123!");
    const headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };
    const post = async <T>(url: string, body?: unknown) => (await (await app.request(url, { method: "POST", headers, body: body ? JSON.stringify(body) : undefined })).json()) as T;
    const tenant = await post<{ id: string }>("/api/tenants/bootstrap");
    try {
      const customer = await post<{ id: string }>("/api/customers", { name: "Gone Ltd" });
      const invoice = await post<{ id: string }>("/api/invoices", { customerId: customer.id, invoiceDate: "2026-12-01", dueDate: "2026-12-02", amount: 80 });
      const accounts = (await (await app.request("/api/accounts", { headers })).json()) as { id: string; name: string }[];
      const id = (name: string) => accounts.find((a) => a.name === name)!.id;
      const entry = await post<{ id: string }>("/api/transactions", {
        type: "JOURNAL_ENTRY",
        transactionDate: "2026-12-14",
        payee: "Gone Ltd",
        postings: [
          { accountId: id("Retained Earnings"), type: "DEBIT", amount: 80 },
          { accountId: id("Accounts Receivable"), type: "CREDIT", amount: 80 }
        ]
      });
      await post(`/api/transactions/${entry.id}/post`);
      const applied = await post<{ status: string; openBalance: number }>(`/api/invoices/${invoice.id}/apply`, { paymentTransactionId: entry.id, amount: 80 });
      expect(applied.status).toBe("PAID");
      expect(applied.openBalance).toBe(0);
    } finally {
      await getSql()`delete from tenants where id = ${tenant.id}`.catch(() => {});
      await deleteUser(user.id);
    }
  });
});

describe("Taxable items, exempt customers and trip vehicles", () => {
  test("the flags and the vehicle are saved and returned", async () => {
    const app = createApp();
    if (!(await localSupabaseStackIsReachable())) return;
    const user = await createConfirmedUser(`flags-${crypto.randomUUID()}@example.com`, "password123!");
    const headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };
    const send = async <T>(method: string, url: string, body?: unknown) => (await (await app.request(url, { method, headers, body: body ? JSON.stringify(body) : undefined })).json()) as T;
    const tenant = await send<{ id: string }>("POST", "/api/tenants/bootstrap");
    try {
      const item = await send<{ id: string; taxable: boolean }>("POST", "/api/products-services", { name: "Taxed", type: "PRODUCT", taxable: true });
      expect(item.taxable).toBe(true);
      expect((await send<{ taxable: boolean }>("PATCH", `/api/products-services/${item.id}`, { name: "Still taxed" })).taxable).toBe(true);
      const customer = await send<{ id: string; taxExempt: boolean }>("POST", "/api/customers", { name: "Charity", taxExempt: true });
      expect(customer.taxExempt).toBe(true);
      expect((await send<{ taxExempt: boolean }>("PATCH", `/api/customers/${customer.id}`, { taxExempt: false })).taxExempt).toBe(false);
      const trip = await send<{ vehicle?: string }>("POST", "/api/mileage-entries", { date: "2026-12-14", miles: 3, ratePerMile: 0.7, type: "BUSINESS", vehicle: "Van" });
      expect(trip.vehicle).toBe("Van");
    } finally {
      await getSql()`delete from tenants where id = ${tenant.id}`.catch(() => {});
      await deleteUser(user.id);
    }
  });
});

describe("Class, location and tax on a bill", () => {
  test("are saved on the bill and written on its ledger entry", async () => {
    const app = createApp();
    if (!(await localSupabaseStackIsReachable())) return;
    const user = await createConfirmedUser(`billtags-${crypto.randomUUID()}@example.com`, "password123!");
    const headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };
    const send = async <T>(method: string, url: string, body?: unknown) => (await (await app.request(url, { method, headers, body: body ? JSON.stringify(body) : undefined })).json()) as T;
    const tenant = await send<{ id: string }>("POST", "/api/tenants/bootstrap");
    try {
      const vendor = await send<{ id: string }>("POST", "/api/vendors", { name: "Supplier" });
      const accounts = await send<{ id: string; category: string }[]>("GET", "/api/accounts");
      const expense = accounts.find((a) => a.category === "EXPENSE")!;
      const bill = await send<{ className?: string; location?: string; taxAmount?: number; postedTransactionId: string }>("POST", "/api/bills", { vendorId: vendor.id, billDate: "2026-12-14", dueDate: "2026-12-30", amount: 107, taxAmount: 7, categoryAccountId: expense.id, className: "Retail", location: "North" });
      expect([bill.className, bill.location, bill.taxAmount]).toEqual(["Retail", "North", 7]);
      const txns = await send<{ id: string; details?: Record<string, string>; postings: { details?: Record<string, string> }[] }[]>("GET", "/api/transactions");
      const entry = txns.find((t) => t.id === bill.postedTransactionId)!;
      expect(entry.details?.location).toBe("North");
      expect(entry.postings.some((p) => p.details?.class === "Retail")).toBe(true);
    } finally {
      await getSql()`delete from tenants where id = ${tenant.id}`.catch(() => {});
      await deleteUser(user.id);
    }
  });
});
