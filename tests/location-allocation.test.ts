import { describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable } from "./helpers/supabase-test-auth";

describe("Location allocations", () => {
  test("can debit and credit one account in two locations, and keep the line locations", async () => {
    const app = createApp();
    if (!(await localSupabaseStackIsReachable())) return;
    const user = await createConfirmedUser(`allocation-${crypto.randomUUID()}@example.com`, "password123!");
    const call = async <T>(method: string, url: string, body?: unknown) => {
      const res = await app.request(url, { method, headers: { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: (await res.json()) as T };
    };
    const tenant = (await call<{ id: string }>("POST", "/api/tenants/bootstrap")).body;
    try {
      const rent = (await call<{ id: string }>("POST", "/api/accounts", { code: "7000", name: "Rent", category: "EXPENSE" })).body;
      const entry = (from: string, to: string) => ({
        type: "JOURNAL_ENTRY",
        transactionDate: "2026-12-01",
        postings: [
          { accountId: rent.id, type: "DEBIT", amount: 40, details: { location: to } },
          { accountId: rent.id, type: "CREDIT", amount: 40, details: { location: from } }
        ]
      });
      expect((await call("POST", "/api/transactions", entry("North", "north"))).status).toBe(400);

      const created = await call<{ id: string }>("POST", "/api/transactions", entry("North", "South"));
      expect(created.status).toBe(201);
      expect((await call("POST", `/api/transactions/${created.body.id}/post`)).status).toBe(200);
      const saved = (await call<{ postings: { details?: Record<string, string> }[] }>("GET", `/api/transactions/${created.body.id}`)).body;
      expect(saved.postings.map((line) => line.details?.location)).toEqual(["South", "North"]);
      const balance = (await call<{ name: string; currentBalance: number }[]>("GET", "/api/accounts")).body.find((account) => account.name === "Rent");
      expect(balance?.currentBalance).toBe(0);
    } finally {
      await getSql()`delete from tenants where id = ${tenant.id}`.catch(() => {});
      await deleteUser(user.id);
    }
  });
});
