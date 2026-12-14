import { describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

describe("Bill and payment approval", () => {
  test("an unapproved bill cannot be paid, and editing it asks again", async () => {
    const app = createApp();
    if (!(await localSupabaseStackIsReachable())) return;
    const user = await createConfirmedUser(`approvals-${crypto.randomUUID()}@example.com`, "password123!");
    const headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };
    const call = (method: string, url: string, body?: unknown) => app.request(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const send = async <T>(method: string, url: string, body?: unknown) => (await (await call(method, url, body)).json()) as T;
    const tenant = await send<{ id: string }>("POST", "/api/tenants/bootstrap");
    try {
      const vendor = await send<{ id: string }>("POST", "/api/vendors", { name: "Supplier" });
      const accounts = await send<{ id: string; category: string }[]>("GET", "/api/accounts");
      const expense = accounts.find((a) => a.category === "EXPENSE")!;
      const bank = accounts.find((a) => a.category === "BANK")!;
      const bill = await send<{ id: string }>("POST", "/api/bills", { vendorId: vendor.id, billDate: "2026-12-14", dueDate: "2026-12-30", amount: 50, categoryAccountId: expense.id });
      expect((await call("PUT", "/api/bill-approvals/settings", { billApproval: true, paymentApproval: true })).status).toBe(200);

      expect((await call("POST", `/api/bills/${bill.id}/pay`, { paymentAccountId: bank.id })).status).toBe(409);
      expect((await call("POST", `/api/bill-approvals/${bill.id}`, { step: "payment" })).status).toBe(409);
      await call("POST", `/api/bill-approvals/${bill.id}`, { step: "bill" });
      const approved = await send<{ approved: Record<string, { bill: boolean; payment: boolean }> }>("POST", `/api/bill-approvals/${bill.id}`, { step: "payment" });
      expect(approved.approved[bill.id]).toEqual({ bill: true, payment: true });

      await call("PATCH", `/api/bills/${bill.id}`, { amount: 60 });
      expect((await call("POST", `/api/bills/${bill.id}/pay`, { paymentAccountId: bank.id })).status).toBe(409);
      await call("POST", `/api/bill-approvals/${bill.id}`, { step: "bill" });
      await call("POST", `/api/bill-approvals/${bill.id}`, { step: "payment" });
      expect((await call("POST", `/api/bills/${bill.id}/pay`, { paymentAccountId: bank.id })).status).toBe(200);
    } finally {
      await getSql()`delete from tenants where id = ${tenant.id}`.catch(() => {});
      await deleteUser(user.id);
    }
  });
});
