import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import {
  createConfirmedUser,
  deleteUser,
  localSupabaseStackIsReachable,
  SUPABASE_URL,
  type TestUser
} from "./helpers/supabase-test-auth";

/**
 * Integration tests for the vendor directory (Expenses & Bills ▸ Vendors,
 * and the source of truth for Team ▸ Contractors / Expenses & Bills ▸
 * 1099s via is1099Contractor). Scoped to the caller's CURRENTLY ACTIVE
 * company only, same rule as ledger-files.ts -- see that test file's own
 * scoping test for the pattern this mirrors.
 *
 * Requires a local Supabase stack (`bunx supabase start`); skips with a
 * warning instead of failing if it isn't reachable.
 */
describe("Vendor routes (directory scoped to the active company)", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  async function bootstrapUser(prefix: string): Promise<{ user: TestUser; headers: HeadersInit; tenantId: string }> {
    const user = await createConfirmedUser(`${prefix}-${crypto.randomUUID()}@example.com`, "password123!");
    createdUserIds.push(user.id);
    const headers = { Authorization: `Bearer ${user.accessToken}` };
    const res = await app.request("/api/tenants/bootstrap", { method: "POST", headers });
    const body = (await res.json()) as { id: string };
    createdTenantIds.push(body.id);
    return { user, headers, tenantId: body.id };
  }

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) {
      console.warn(
        "Local Supabase/Postgres not reachable at " + SUPABASE_URL + " -- skipping vendors integration tests. Run `bunx supabase start` to enable them."
      );
      return;
    }
    app = createApp();
  });

  afterAll(async () => {
    if (!reachable) return;
    for (const tenantId of createdTenantIds) {
      await getSql()`delete from tenants where id = ${tenantId}`.catch(() => {});
    }
    for (const userId of createdUserIds) {
      await deleteUser(userId);
    }
  });

  test("list is empty for a fresh company", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("empty");

    const res = await app.request("/api/vendors", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test("create adds a vendor to the active company's list", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("create");

    const createRes = await app.request("/api/vendors", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Acme Office Supply", companyName: "Acme Office Supply LLC", is1099Contractor: true })
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { id: string; name: string; companyName?: string; is1099Contractor: boolean; status: string };
    expect(created.name).toBe("Acme Office Supply");
    expect(created.companyName).toBe("Acme Office Supply LLC");
    expect(created.is1099Contractor).toBe(true);
    expect(created.status).toBe("ACTIVE");

    const listRes = await app.request("/api/vendors", { headers });
    const list = (await listRes.json()) as Array<{ name: string }>;
    expect(list.map((v) => v.name)).toEqual(["Acme Office Supply"]);
  });

  test("create requires only a name", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("minimal");

    const res = await app.request("/api/vendors", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Just A Name" })
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { name: string; is1099Contractor: boolean; email?: string };
    expect(created.name).toBe("Just A Name");
    expect(created.is1099Contractor).toBe(false);
    expect(created.email).toBeUndefined();
  });

  test("PATCH updates a subset of fields, leaving others untouched", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("patch");

    const created = (await (
      await app.request("/api/vendors", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Original Name", email: "original@example.com" })
      })
    ).json()) as { id: string };

    const patchRes = await app.request(`/api/vendors/${created.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "555-0100" })
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { name: string; email?: string; phone?: string };
    expect(patched.name).toBe("Original Name");
    expect(patched.email).toBe("original@example.com");
    expect(patched.phone).toBe("555-0100");
  });

  test("w9Received defaults to false and can be toggled independently of other fields", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("w9");

    const created = (await (
      await app.request("/api/vendors", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Contractor With No W-9 Yet", is1099Contractor: true })
      })
    ).json()) as { id: string; w9Received: boolean };
    expect(created.w9Received).toBe(false);

    const patchRes = await app.request(`/api/vendors/${created.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ w9Received: true })
    });
    const patched = (await patchRes.json()) as { w9Received: boolean; is1099Contractor: boolean };
    expect(patched.w9Received).toBe(true);
    expect(patched.is1099Contractor).toBe(true);
  });

  test("PATCH can archive a vendor", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("archive");

    const created = (await (
      await app.request("/api/vendors", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Retiring Vendor" })
      })
    ).json()) as { id: string };

    const patchRes = await app.request(`/api/vendors/${created.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ status: "ARCHIVED" })
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { status: string }).status).toBe("ARCHIVED");
  });

  test("DELETE removes a vendor", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("delete");

    const created = (await (
      await app.request("/api/vendors", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Disposable Vendor" })
      })
    ).json()) as { id: string };

    const deleteRes = await app.request(`/api/vendors/${created.id}`, { method: "DELETE", headers });
    expect(deleteRes.status).toBe(204);

    const list = (await (await app.request("/api/vendors", { headers })).json()) as unknown[];
    expect(list).toEqual([]);
  });

  test("operations on an unknown vendorId return 404", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("unknown-id");
    const fakeId = crypto.randomUUID();

    expect(
      (
        await app.request(`/api/vendors/${fakeId}`, {
          method: "PATCH",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "x" })
        })
      ).status
    ).toBe(404);
    expect((await app.request(`/api/vendors/${fakeId}`, { method: "DELETE", headers })).status).toBe(404);
  });

  test("list only shows the currently active company's vendors, not other companies'", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("scoping");

    await app.request("/api/vendors", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Primary Co Vendor" })
    });

    await app.request("/api/companies", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Second Co" })
    });
    await app.request("/api/companies/Second%20Co/switch", { method: "POST", headers });
    await app.request("/api/vendors", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Second Co Vendor" })
    });

    const secondCoList = (await (await app.request("/api/vendors", { headers })).json()) as Array<{ name: string }>;
    expect(secondCoList.map((v) => v.name)).toEqual(["Second Co Vendor"]);

    await app.request("/api/companies/company/switch", { method: "POST", headers });
    const primaryList = (await (await app.request("/api/vendors", { headers })).json()) as Array<{ name: string }>;
    expect(primaryList.map((v) => v.name)).toEqual(["Primary Co Vendor"]);
  });

  test("deleting a company cascades to its vendors", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("cascade");

    await app.request("/api/companies", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Disposable Co" })
    });
    await app.request("/api/companies/Disposable%20Co/switch", { method: "POST", headers });
    const created = (await (
      await app.request("/api/vendors", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Doomed Vendor" })
      })
    ).json()) as { id: string };

    await app.request("/api/companies/company/switch", { method: "POST", headers });
    await app.request("/api/companies/Disposable%20Co", { method: "DELETE", headers });

    const res = await app.request(`/api/vendors/${created.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "should 404" })
    });
    expect(res.status).toBe(404);
  });

  // --- The whole QuickBooks vendor panel ---

  const json = (headers: HeadersInit) => ({ ...headers, "Content-Type": "application/json" });

  test("every field of the vendor panel is saved and returned", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("full");

    const res = await app.request("/api/vendors", {
      method: "POST",
      headers: json(headers),
      body: JSON.stringify({
        name: "Airtek",
        companyName: "Airtek LLC",
        title: "Mr",
        firstName: "Ann",
        middleName: "B",
        lastName: "Cole",
        suffix: "Jr",
        email: "billing@airtek.example",
        phone: "555-0100",
        cc: "cc@airtek.example",
        bcc: "bcc@airtek.example",
        mobile: "555-0101",
        fax: "555-0102",
        other: "Ext 4",
        website: "https://airtek.example",
        printName: "Airtek Incorporated",
        street1: "Av. 4 Bella Vista",
        street2: "Piso 2",
        city: "Maracaibo",
        state: "Zulia",
        zip: "4001",
        country: "Venezuela",
        notes: "Pays on the 5th",
        achRouting: "021000021",
        achAccountNumber: "000123456789",
        taxId: "12-3456789",
        terms: "NET_30",
        accountNo: "ACC-9",
        defaultExpenseAccountId: "some-account-id",
        is1099Contractor: true
      })
    });
    expect(res.status).toBe(200);
    const v = (await res.json()) as Record<string, unknown>;
    expect(v).toMatchObject({
      name: "Airtek",
      companyName: "Airtek LLC",
      title: "Mr",
      firstName: "Ann",
      middleName: "B",
      lastName: "Cole",
      suffix: "Jr",
      email: "billing@airtek.example",
      phone: "555-0100",
      cc: "cc@airtek.example",
      bcc: "bcc@airtek.example",
      mobile: "555-0101",
      fax: "555-0102",
      other: "Ext 4",
      website: "https://airtek.example",
      printName: "Airtek Incorporated",
      street1: "Av. 4 Bella Vista",
      street2: "Piso 2",
      city: "Maracaibo",
      state: "Zulia",
      zip: "4001",
      country: "Venezuela",
      notes: "Pays on the 5th",
      achRouting: "021000021",
      achAccountLast4: "6789",
      taxId: "12-3456789",
      terms: "NET_30",
      accountNo: "ACC-9",
      is1099Contractor: true
    });
    // The one-line address is built from its parts.
    expect(v.address).toBe("Av. 4 Bella Vista, Piso 2, Maracaibo, Zulia 4001, Venezuela");

    // The list returns the same thing.
    const list = (await (await app.request("/api/vendors", { headers })).json()) as Array<Record<string, unknown>>;
    expect(list[0]).toMatchObject({ notes: "Pays on the 5th", terms: "NET_30", achAccountLast4: "6789" });
  });

  test("the full bank account number is never stored or returned, only its last four digits", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("ach");

    const res = await app.request("/api/vendors", { method: "POST", headers: json(headers), body: JSON.stringify({ name: "Bank Vendor", achAccountNumber: "9876543210123" }) });
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).not.toContain("9876543210123");
    expect(JSON.parse(body).achAccountLast4).toBe("0123");
    expect(JSON.parse(body).achAccountNumber).toBeUndefined();

    const rows = await getSql()`select * from vendors where id = ${JSON.parse(body).id}`;
    expect(JSON.stringify(rows[0])).not.toContain("9876543210123");
  });

  test("PATCH can clear a field with null or an empty string, and leaves the rest alone", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("clear");
    const created = (await (
      await app.request("/api/vendors", {
        method: "POST",
        headers: json(headers),
        body: JSON.stringify({ name: "Clearable", email: "a@b.example", phone: "555", website: "w.example", terms: "NET_15", achRouting: "021000021", achAccountNumber: "123456789", street1: "1 Main", city: "Miami" })
      })
    ).json()) as { id: string };

    const res = await app.request(`/api/vendors/${created.id}`, {
      method: "PATCH",
      headers: json(headers),
      body: JSON.stringify({ email: null, phone: "", terms: null, achRouting: null, achAccountNumber: null })
    });
    expect(res.status).toBe(200);
    const v = (await res.json()) as Record<string, unknown>;
    expect(v.email).toBeUndefined();
    expect(v.phone).toBeUndefined();
    expect(v.terms).toBeUndefined();
    expect(v.achRouting).toBeUndefined();
    expect(v.achAccountLast4).toBeUndefined();
    // Untouched fields stay.
    expect(v.website).toBe("w.example");
    expect(v.street1).toBe("1 Main");
    expect(v.address).toBe("1 Main, Miami");
  });

  test("changing one address part rebuilds the one-line address from all of them", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("addr");
    const created = (await (
      await app.request("/api/vendors", { method: "POST", headers: json(headers), body: JSON.stringify({ name: "Addr", street1: "1 Main", city: "Miami", state: "FL", zip: "33101" }) })
    ).json()) as { id: string; address: string };
    expect(created.address).toBe("1 Main, Miami, FL 33101");

    const patched = (await (await app.request(`/api/vendors/${created.id}`, { method: "PATCH", headers: json(headers), body: JSON.stringify({ city: "Tampa", country: "USA" }) })).json()) as { address: string };
    expect(patched.address).toBe("1 Main, Tampa, FL 33101, USA");

    const cleared = (await (await app.request(`/api/vendors/${created.id}`, { method: "PATCH", headers: json(headers), body: JSON.stringify({ street1: null, city: null, state: null, zip: null, country: null }) })).json()) as { address?: string };
    expect(cleared.address).toBeUndefined();
  });

  test("the only required field is the name; bad values are refused", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("validate");
    const post = (body: unknown) => app.request("/api/vendors", { method: "POST", headers: json(headers), body: JSON.stringify(body) });

    expect((await post({})).status).toBe(400);
    expect((await post({ name: "   " })).status).toBe(400);
    expect((await post({ name: "Ok" })).status).toBe(200);
    expect((await post({ name: "Bad routing", achRouting: "12345" })).status).toBe(400);
    expect((await post({ name: "Bad account", achAccountNumber: "123" })).status).toBe(400);
    expect((await post({ name: "Bad terms", terms: "NET_99" })).status).toBe(400);
    expect((await post({ name: "Too long", notes: "x".repeat(4001) })).status).toBe(400);
  });

  // --- Merge contacts ---

  test("merging moves a vendor's bills and ledger transactions to the other vendor and deletes it", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("merge");
    const create = async (name: string, extra: object = {}) =>
      ((await (await app.request("/api/vendors", { method: "POST", headers: json(headers), body: JSON.stringify({ name, ...extra }) })).json()) as { id: string }).id;
    const fromId = await create("Airtek Old", { email: "old@airtek.example" });
    const intoId = await create("Airtek", { email: "keep@airtek.example" });

    const accounts = (await (await app.request("/api/accounts", { headers })).json()) as Array<{ id: string; category: string }>;
    const expense = accounts.find((a) => a.category === "EXPENSE")!;
    const bill = (await (
      await app.request("/api/bills", {
        method: "POST",
        headers: json(headers),
        body: JSON.stringify({ vendorId: fromId, billDate: "2026-03-01", dueDate: "2026-03-31", amount: 120, categoryAccountId: expense.id })
      })
    ).json()) as { id: string; postedTransactionId: string };
    const before = (await (await app.request(`/api/transactions/${bill.postedTransactionId}`, { headers })).json()) as { payee: string };
    expect(before.payee).toBe("Airtek Old");

    const res = await app.request(`/api/vendors/${fromId}/merge`, { method: "POST", headers: json(headers), body: JSON.stringify({ intoVendorId: intoId }) });
    expect(res.status).toBe(200);
    const result = (await res.json()) as { vendor: { id: string; name: string; email?: string }; moved: { transactions: number; bills: number; receipts: number } };
    expect(result.vendor).toMatchObject({ id: intoId, name: "Airtek", email: "keep@airtek.example" });
    expect(result.moved).toEqual({ transactions: 1, bills: 1, receipts: 0 });

    // The transaction now carries the new name, the bill the new vendor, and the old vendor is gone.
    const after = (await (await app.request(`/api/transactions/${bill.postedTransactionId}`, { headers })).json()) as { payee: string };
    expect(after.payee).toBe("Airtek");
    const bills = (await (await app.request("/api/bills", { headers })).json()) as Array<{ id: string; vendorId: string }>;
    expect(bills.find((b) => b.id === bill.id)?.vendorId).toBe(intoId);
    const vendors = (await (await app.request("/api/vendors", { headers })).json()) as Array<{ id: string }>;
    expect(vendors.map((v) => v.id)).toEqual([intoId]);
  });

  test("a vendor can't be merged into itself, and both vendors must belong to this company", async () => {
    if (!reachable) return;
    const mine = await bootstrapUser("merge-own");
    const other = await bootstrapUser("merge-other");
    const make = async (headers: HeadersInit, name: string) =>
      ((await (await app.request("/api/vendors", { method: "POST", headers: json(headers), body: JSON.stringify({ name }) })).json()) as { id: string }).id;
    const a = await make(mine.headers, "A");
    const b = await make(mine.headers, "B");
    const foreign = await make(other.headers, "Foreign");
    const merge = (id: string, into: string) => app.request(`/api/vendors/${id}/merge`, { method: "POST", headers: json(mine.headers), body: JSON.stringify({ intoVendorId: into }) });

    expect((await merge(a, a)).status).toBe(400);
    expect((await merge(a, foreign)).status).toBe(404);
    expect((await merge(foreign, a)).status).toBe(404);
    expect((await merge(a, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    // Nothing was merged or deleted by the refused attempts.
    const list = (await (await app.request("/api/vendors", { headers: mine.headers })).json()) as Array<{ id: string }>;
    expect(list.map((v) => v.id).sort()).toEqual([a, b].sort());
  });

  test("merging leaves a customer or employee with the same name untouched", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("merge-shared");
    const post = async (path: string, payload: unknown) => (await app.request(path, { method: "POST", headers: json(headers), body: JSON.stringify(payload) })).json() as Promise<{ id: string }>;
    const fromId = (await post("/api/vendors", { name: "Shared Name" })).id;
    const intoId = (await post("/api/vendors", { name: "Target Vendor" })).id;
    await post("/api/customers", { name: "Shared Name" });

    const accounts = (await (await app.request("/api/accounts", { headers })).json()) as Array<{ id: string; category: string }>;
    const bank = accounts.find((a) => a.category === "BANK")!;
    const expense = accounts.find((a) => a.category === "EXPENSE")!;
    const income = accounts.find((a) => a.category === "INCOME")!;
    const make = async (type: string, payee: string, debit: string, credit: string) => {
      const created = (await post("/api/transactions", {
        type,
        transactionDate: "2026-03-05",
        payee,
        sourceAccountId: bank.id,
        postings: [
          { accountId: debit, type: "DEBIT", amount: 40 },
          { accountId: credit, type: "CREDIT", amount: 40 }
        ]
      })) as { id: string };
      await app.request(`/api/transactions/${created.id}/post`, { method: "POST", headers });
      return created.id;
    };
    const vendorSide = await make("EXPENSE", "Shared Name", expense.id, bank.id);
    const customerSide = await make("DEPOSIT", "Shared Name", bank.id, income.id);

    const res = await app.request(`/api/vendors/${fromId}/merge`, { method: "POST", headers: json(headers), body: JSON.stringify({ intoVendorId: intoId }) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { moved: { transactions: number } }).moved.transactions).toBe(1);

    const payeeOf = async (id: string) => ((await (await app.request(`/api/transactions/${id}`, { headers })).json()) as { payee: string }).payee;
    expect(await payeeOf(vendorSide)).toBe("Target Vendor");
    expect(await payeeOf(customerSide)).toBe("Shared Name");
  });
});
