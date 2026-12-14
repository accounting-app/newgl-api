import { describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

describe("Paying a bill by check", () => {
  test("keeps the check number, or queues the check for printing", async () => {
    const app = createApp();
    if (!(await localSupabaseStackIsReachable())) return;
    const user = await createConfirmedUser(`check-number-${crypto.randomUUID()}@example.com`, "password123!");
    const call = async <T>(method: string, url: string, body?: unknown) => {
      const res = await app.request(url, { method, headers: { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: (await res.json()) as T };
    };
    const tenant = (await call<{ id: string }>("POST", "/api/tenants/bootstrap")).body;
    try {
      const account = async (code: string, name: string, category: string) => (await call<{ id: string }>("POST", "/api/accounts", { code, name, category })).body.id;
      const rent = await account("7000", "Rent", "EXPENSE");
      const bank = await account("1001", "Operating", "BANK");
      const vendor = (await call<{ id: string }>("POST", "/api/vendors", { name: "Landlord" })).body;
      const pay = async (extra: Record<string, unknown>) => {
        const bill = (await call<{ id: string }>("POST", "/api/bills", { vendorId: vendor.id, billNumber: "B-1", billDate: "2026-12-01", dueDate: "2026-12-31", amount: 10, categoryAccountId: rent })).body;
        const paid = await call<{ paymentTransactionId?: string; payments: { transactionId: string }[] }>("POST", `/api/bills/${bill.id}/pay`, { paymentAccountId: bank, paymentDate: "2026-12-02", ...extra });
        expect(paid.status).toBe(200);
        const id = paid.body.payments[0]?.transactionId ?? paid.body.paymentTransactionId;
        return (await call<{ referenceNumber?: string; details?: Record<string, string> }>("GET", `/api/transactions/${id}`)).body;
      };

      expect((await pay({ referenceNumber: "1042" })).referenceNumber).toBe("1042");
      expect((await pay({})).referenceNumber).toBe("B-1");
      const queued = await pay({ printLater: true, referenceNumber: "1043" });
      expect(queued.details?.printLater).toBe("1");
      expect(queued.referenceNumber).toBeUndefined();
    } finally {
      await getSql()`delete from tenants where id = ${tenant.id}`.catch(() => {});
      await deleteUser(user.id);
    }
  });
});
