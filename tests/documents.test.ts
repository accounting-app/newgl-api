import { describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

describe("Purchase orders, sales orders and delayed charges and credits", () => {
  test("are saved per company, checked against the right contact, and never post to the books", async () => {
    const app = createApp();
    if (!(await localSupabaseStackIsReachable())) return;
    const users = await Promise.all([1, 2].map(() => createConfirmedUser(`docs-${crypto.randomUUID()}@example.com`, "password123!")));
    const as = (token: string) => async <T>(method: string, url: string, body?: unknown) => {
      const res = await app.request(url, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: (res.status === 204 ? undefined : await res.json()) as T };
    };
    const [mine, theirs] = users.map((u) => as(u.accessToken));
    const tenants = await Promise.all([mine!, theirs!].map(async (call) => (await call<{ id: string }>("POST", "/api/tenants/bootstrap")).body));
    try {
      const customer = (await mine!<{ id: string }>("POST", "/api/customers", { name: "Acme" })).body;
      const vendor = (await mine!<{ id: string }>("POST", "/api/vendors", { name: "Supplier" })).body;
      type Doc = { id: string; amount: number; taxAmount: number; status: string; convertedId?: string };

      const order = await mine!<Doc>("POST", "/api/documents", { kind: "SALES_ORDER", contactId: customer.id, docDate: "2026-12-01", taxRate: 10, lines: [{ amount: 100, taxable: true }, { amount: 50 }] });
      expect(order.status).toBe(200);
      expect([order.body.amount, order.body.taxAmount, order.body.status]).toEqual([160, 10, "OPEN"]);
      // A purchase order is for a vendor, so a customer id is refused.
      expect((await mine!("POST", "/api/documents", { kind: "PURCHASE_ORDER", contactId: customer.id, docDate: "2026-12-01", lines: [{ amount: 1 }] })).status).toBe(404);
      expect((await mine!("POST", "/api/documents", { kind: "PURCHASE_ORDER", contactId: vendor.id, docDate: "2026-12-01", lines: [{ amount: 1 }] })).status).toBe(200);

      expect((await mine!<Doc[]>("GET", "/api/documents?kind=SALES_ORDER")).body).toHaveLength(1);
      expect((await theirs!<Doc[]>("GET", "/api/documents?kind=SALES_ORDER")).body).toHaveLength(0);
      expect((await theirs!("PATCH", `/api/documents/${order.body.id}`, { status: "CLOSED" })).status).toBe(404);
      expect((await theirs!("DELETE", `/api/documents/${order.body.id}`)).status).toBe(404);

      const converted = crypto.randomUUID();
      const closed = (await mine!<Doc>("PATCH", `/api/documents/${order.body.id}`, { status: "CLOSED", convertedId: converted })).body;
      expect([closed.status, closed.convertedId, closed.amount]).toEqual(["CLOSED", converted, 160]);
      expect((await mine!<Doc>("PATCH", `/api/documents/${order.body.id}`, { status: "OPEN" })).body.convertedId).toBeUndefined();

      const accounts = (await mine!<{ currentBalance: number }[]>("GET", "/api/accounts")).body;
      expect(accounts.every((account) => !account.currentBalance)).toBe(true);
      expect((await mine!("DELETE", `/api/documents/${order.body.id}`)).status).toBe(204);
    } finally {
      for (const tenant of tenants) await getSql()`delete from tenants where id = ${tenant.id}`.catch(() => {});
      for (const user of users) await deleteUser(user.id);
    }
  });
});
