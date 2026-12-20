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
 * Integration tests for Invoices -- the AR mirror of Bills. See
 * bills.test.ts for the template this closely follows.
 *
 * Requires a local Supabase stack (`bunx supabase start`); skips with a
 * warning instead of failing if it isn't reachable.
 */
describe("Invoice routes (metadata + real ledger postings, scoped to the active company)", () => {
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

  async function createCustomer(headers: HeadersInit, name: string): Promise<string> {
    const res = await app.request("/api/customers", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name })
    });
    return ((await res.json()) as { id: string }).id;
  }

  async function findAccount(headers: HeadersInit, category: string): Promise<{ id: string; name: string } | undefined> {
    const accounts = (await (await app.request("/api/accounts", { headers })).json()) as Array<{ id: string; name: string; category: string }>;
    return accounts.find((a) => a.category === category);
  }

  async function findAccountByName(headers: HeadersInit, category: string, name: string): Promise<{ id: string; name: string } | undefined> {
    const accounts = (await (await app.request("/api/accounts", { headers })).json()) as Array<{ id: string; name: string; category: string }>;
    return accounts.find((a) => a.category === category && a.name === name);
  }

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) {
      console.warn(
        "Local Supabase/Postgres not reachable at " + SUPABASE_URL + " -- skipping invoices integration tests. Run `bunx supabase start` to enable them."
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

  test("a discount and a shipping fee change the total and the ledger entry, and balance", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("inv-adjust");
    const customerId = await createCustomer(headers, "Adjust Customer");
    const json = { ...headers, "Content-Type": "application/json" };
    const created = await app.request("/api/invoices", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ customerId, invoiceDate: "2026-12-15", dueDate: "2027-01-14", taxRate: 10, lines: [{ description: "Work", amount: 100, taxable: true }], details: { discount: { type: "PERCENT", value: 10 }, shippingFee: 5, deposit: { type: "PERCENT", value: 50 } } })
    });
    expect(created.status).toBe(200);
    const invoice = (await created.json()) as { id: string; amount: number; taxAmount: number; postedTransactionId: string; details: { deposit?: unknown } };
    // 100 - 10 discount + 5 shipping + tax of 10% on the discounted 90
    expect(invoice.taxAmount).toBe(9);
    expect(invoice.amount).toBe(104);
    expect(invoice.details.deposit).toEqual({ type: "PERCENT", value: 50 });
    const txn = await app.request(`/api/transactions/${invoice.postedTransactionId}`, { headers });
    const posted = (await txn.json()) as { postings: { type: string; amount: number }[] };
    const sum = (type: string) => posted.postings.filter((p) => p.type === type).reduce((t, p) => t + Math.round(p.amount * 100), 0);
    expect(sum("DEBIT")).toBe(sum("CREDIT"));
    expect(sum("DEBIT")).toBe(11400);

    const changed = await app.request(`/api/invoices/${invoice.id}`, { method: "PATCH", headers: json, body: JSON.stringify({ details: { discount: { type: "AMOUNT", value: 20 } } }) });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { amount: number }).amount).toBe(88);
  });

  test("the form's extras (terms, payment instructions, statement memo, line service date) are kept and can be changed", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("inv-details");
    const customerId = await createCustomer(headers, "Details Customer");
    const json = { ...headers, "Content-Type": "application/json" };
    const created = await app.request("/api/invoices", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ customerId, invoiceDate: "2026-12-15", dueDate: "2027-01-14", lines: [{ description: "Work", amount: 50, serviceDate: "2026-12-10" }], details: { terms: "NET_30", paymentInstructions: "Pay by check", statementMemo: "Hidden note", delivery: "SEND_LATER" } })
    });
    expect(created.status).toBe(200);
    const invoice = (await created.json()) as { id: string; details: Record<string, string>; lines: { serviceDate?: string }[] };
    expect(invoice.details).toMatchObject({ terms: "NET_30", paymentInstructions: "Pay by check", statementMemo: "Hidden note", delivery: "SEND_LATER" });
    expect(invoice.lines[0].serviceDate).toBe("2026-12-10");
    const patched = await app.request(`/api/invoices/${invoice.id}`, { method: "PATCH", headers: json, body: JSON.stringify({ details: { terms: "NET_60" } }) });
    expect(((await patched.json()) as { details: Record<string, string> }).details).toEqual({ terms: "NET_60" });
    const untouched = await app.request(`/api/invoices/${invoice.id}`, { method: "PATCH", headers: json, body: JSON.stringify({ memo: "Thanks" }) });
    expect(((await untouched.json()) as { details: Record<string, string> }).details).toEqual({ terms: "NET_60" });
  });

  test("list is empty for a fresh company", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("empty");

    const res = await app.request("/api/invoices", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test("create posts a real Dr Accounts Receivable / Cr Income transaction, creating the AR account on first use", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("create");
    const customerId = await createCustomer(headers, "Jane Smith");

    expect(await findAccount(headers, "ACCOUNTS_RECEIVABLE")).toBeUndefined();

    const createRes = await app.request("/api/invoices", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ customerId, invoiceDate: "2026-03-01", dueDate: "2026-03-31", amount: 500, memo: "March consulting" })
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { id: string; status: string; postedTransactionId?: string };
    expect(created.status).toBe("OPEN");
    expect(created.postedTransactionId).toBeTruthy();

    const arAccount = await findAccount(headers, "ACCOUNTS_RECEIVABLE");
    expect(arAccount).toBeDefined();
    expect(arAccount!.name).toBe("Accounts Receivable");
    // The bootstrap tenant's seed ledger already has several INCOME
    // accounts (see data/company.bean), but none of them is literally named
    // "Sales Income" -- find-or-create must match on name, not just
    // category, or it'd silently post revenue to an unrelated existing
    // income account (e.g. "Billable Expense Income"). So this still
    // creates a new "Sales Income" account, same as the fresh, no-template
    // company case below.
    const incomeAccount = await findAccountByName(headers, "INCOME", "Sales Income");
    expect(incomeAccount).toBeDefined();

    const txn = (await (await app.request(`/api/transactions/${created.postedTransactionId}`, { headers })).json()) as {
      status: string;
      postings: Array<{ accountId: string; type: string; amount: number }>;
    };
    expect(txn.status).toBe("POSTED");
    expect(txn.postings).toEqual(
      expect.arrayContaining([
        { accountId: arAccount!.id, type: "DEBIT", amount: 500 },
        { accountId: incomeAccount!.id, type: "CREDIT", amount: 500 }
      ])
    );
  });

  test("create makes a new 'Sales Income' account when the company has no income account at all", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("no-income-account");

    // A company created with none of templateId/duplicateFromName/content
    // starts completely blank -- no accounts at all (unlike the bootstrap
    // tenant's seeded demo company).
    await app.request("/api/companies", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Blank Co" })
    });
    await app.request("/api/companies/Blank%20Co/switch", { method: "POST", headers });
    expect(await findAccount(headers, "INCOME")).toBeUndefined();

    const customerId = await createCustomer(headers, "Someone");
    const created = (await (
      await app.request("/api/invoices", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 75 })
      })
    ).json()) as { postedTransactionId: string };

    const incomeAccount = await findAccount(headers, "INCOME");
    expect(incomeAccount).toBeDefined();
    expect(incomeAccount!.name).toBe("Sales Income");

    const txn = (await (await app.request(`/api/transactions/${created.postedTransactionId}`, { headers })).json()) as {
      postings: Array<{ accountId: string; type: string; amount: number }>;
    };
    expect(txn.postings).toEqual(expect.arrayContaining([{ accountId: incomeAccount!.id, type: "CREDIT", amount: 75 }]));
  });

  test("create uses the product/service's own income account when it has one", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("with-product");
    const customerId = await createCustomer(headers, "Acme Corp");
    const incomeAccount = await findAccount(headers, "INCOME");

    const productRes = await app.request("/api/products-services", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Consulting hour", type: "SERVICE", incomeAccountId: incomeAccount!.id })
    });
    const productServiceId = ((await productRes.json()) as { id: string }).id;

    const created = (await (
      await app.request("/api/invoices", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, productServiceId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 250 })
      })
    ).json()) as { postedTransactionId: string };

    const txn = (await (await app.request(`/api/transactions/${created.postedTransactionId}`, { headers })).json()) as {
      postings: Array<{ accountId: string; type: string; amount: number }>;
    };
    expect(txn.postings).toEqual(expect.arrayContaining([{ accountId: incomeAccount!.id, type: "CREDIT", amount: 250 }]));
  });

  test("create requires a customer that belongs to this company", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("bad-customer");

    const res = await app.request("/api/invoices", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ customerId: crypto.randomUUID(), invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 10 })
    });
    expect(res.status).toBe(404);
  });

  test("PATCH reposts when the amount changes, voiding the old transaction", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("patch-amount");
    const customerId = await createCustomer(headers, "Customer B");

    const created = (await (
      await app.request("/api/invoices", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 100 })
      })
    ).json()) as { id: string; postedTransactionId: string };

    const patchRes = await app.request(`/api/invoices/${created.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ amount: 175 })
    });
    const patched = (await patchRes.json()) as { amount: number; postedTransactionId?: string };
    expect(patched.amount).toBe(175);
    expect(patched.postedTransactionId).not.toBe(created.postedTransactionId);

    const oldTxn = (await (await app.request(`/api/transactions/${created.postedTransactionId}`, { headers })).json()) as { status: string };
    expect(oldTxn.status).toBe("VOIDED");
  });

  test("PATCH rejects editing a paid invoice", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("patch-paid");
    const customerId = await createCustomer(headers, "Customer C");
    const bankAccount = await findAccount(headers, "BANK");

    const created = (await (
      await app.request("/api/invoices", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 50 })
      })
    ).json()) as { id: string };

    await app.request(`/api/invoices/${created.id}/pay`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ depositAccountId: bankAccount!.id })
    });

    const patchRes = await app.request(`/api/invoices/${created.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ memo: "too late" })
    });
    expect(patchRes.status).toBe(409);
  });

  test("pay posts a real Dr Bank / Cr Accounts Receivable transaction and marks the invoice paid", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("pay");
    const customerId = await createCustomer(headers, "Customer D");
    const bankAccount = await findAccount(headers, "BANK");

    const created = (await (
      await app.request("/api/invoices", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 300 })
      })
    ).json()) as { id: string };

    const payRes = await app.request(`/api/invoices/${created.id}/pay`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ depositAccountId: bankAccount!.id, paymentDate: "2026-02-01" })
    });
    expect(payRes.status).toBe(200);
    const paid = (await payRes.json()) as { status: string; paymentTransactionId?: string };
    expect(paid.status).toBe("PAID");

    const arAccount = await findAccount(headers, "ACCOUNTS_RECEIVABLE");
    const txn = (await (await app.request(`/api/transactions/${paid.paymentTransactionId}`, { headers })).json()) as {
      status: string;
      postings: Array<{ accountId: string; type: string; amount: number }>;
    };
    expect(txn.status).toBe("POSTED");
    expect(txn.postings).toEqual(
      expect.arrayContaining([
        { accountId: bankAccount!.id, type: "DEBIT", amount: 300 },
        { accountId: arAccount!.id, type: "CREDIT", amount: 300 }
      ])
    );
  });

  test("pay rejects an invoice that isn't open", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("pay-twice");
    const customerId = await createCustomer(headers, "Customer E");
    const bankAccount = await findAccount(headers, "BANK");

    const created = (await (
      await app.request("/api/invoices", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 40 })
      })
    ).json()) as { id: string };

    await app.request(`/api/invoices/${created.id}/pay`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ depositAccountId: bankAccount!.id })
    });

    const secondPay = await app.request(`/api/invoices/${created.id}/pay`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ depositAccountId: bankAccount!.id })
    });
    expect(secondPay.status).toBe(409);
  });

  test("DELETE voids the posted transaction and removes the invoice", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("delete");
    const customerId = await createCustomer(headers, "Customer F");

    const created = (await (
      await app.request("/api/invoices", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 60 })
      })
    ).json()) as { id: string; postedTransactionId: string };

    const deleteRes = await app.request(`/api/invoices/${created.id}`, { method: "DELETE", headers });
    expect(deleteRes.status).toBe(204);

    const list = (await (await app.request("/api/invoices", { headers })).json()) as unknown[];
    expect(list).toEqual([]);

    const txn = (await (await app.request(`/api/transactions/${created.postedTransactionId}`, { headers })).json()) as { status: string };
    expect(txn.status).toBe("VOIDED");
  });

  test("DELETE rejects a paid invoice", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("delete-paid");
    const customerId = await createCustomer(headers, "Customer G");
    const bankAccount = await findAccount(headers, "BANK");

    const created = (await (
      await app.request("/api/invoices", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 20 })
      })
    ).json()) as { id: string };
    await app.request(`/api/invoices/${created.id}/pay`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ depositAccountId: bankAccount!.id })
    });

    const deleteRes = await app.request(`/api/invoices/${created.id}`, { method: "DELETE", headers });
    expect(deleteRes.status).toBe(409);
  });

  test("deleting a customer with invoices against it is rejected, not silently orphaned", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("customer-fk");
    const customerId = await createCustomer(headers, "Customer H");

    await app.request("/api/invoices", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ customerId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 15 })
    });

    const deleteRes = await app.request(`/api/customers/${customerId}`, { method: "DELETE", headers });
    expect(deleteRes.status).toBe(409);
  });

  test("list only shows the currently active company's invoices, not other companies'", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("scoping");
    const primaryCustomerId = await createCustomer(headers, "Primary Customer");

    await app.request("/api/invoices", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ customerId: primaryCustomerId, invoiceDate: "2026-01-01", dueDate: "2026-01-31", amount: 10 })
    });

    await app.request("/api/companies", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Second Co", templateId: "freelancer" })
    });
    await app.request("/api/companies/Second%20Co/switch", { method: "POST", headers });
    const secondCustomerId = await createCustomer(headers, "Second Co Customer");
    await app.request("/api/invoices", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ customerId: secondCustomerId, invoiceDate: "2026-01-02", dueDate: "2026-02-01", amount: 20 })
    });

    const secondCoList = (await (await app.request("/api/invoices", { headers })).json()) as Array<{ amount: number }>;
    expect(secondCoList.map((i) => i.amount)).toEqual([20]);

    await app.request("/api/companies/company/switch", { method: "POST", headers });
    const primaryList = (await (await app.request("/api/invoices", { headers })).json()) as Array<{ amount: number }>;
    expect(primaryList.map((i) => i.amount)).toEqual([10]);
  });

  test("a linked payment keeps its amount, and deleting it reopens the invoice", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("linked");
    const json = { ...headers, "Content-Type": "application/json" };
    const customerId = await createCustomer(headers, "Jane Smith");
    const bank = (await findAccount(headers, "BANK"))!;
    const created = (await (
      await app.request("/api/invoices", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ customerId, invoiceDate: "2026-03-01", dueDate: "2026-03-31", amount: 500 })
      })
    ).json()) as { id: string };
    const paid = (await (
      await app.request(`/api/invoices/${created.id}/pay`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ depositAccountId: bank.id, paymentDate: "2026-03-05" })
      })
    ).json()) as { paymentTransactionId: string };

    const entries = (await (await app.request(`/api/accounts/${bank.id}/register`, { headers })).json()) as Array<{ id: string; transactionId: string }>;
    const entry = entries.find((item) => item.transactionId === paid.paymentTransactionId)!;
    const changed = await app.request(`/api/register/${entry.id}`, {
      method: "PATCH",
      headers: json,
      body: JSON.stringify({ date: "2026-03-05", deposit: 400 })
    });
    expect(changed.status).toBe(400);

    const deleted = await app.request(`/api/register/${entry.id}`, { method: "DELETE", headers });
    expect(deleted.status).toBe(200);
    const invoices = (await (await app.request("/api/invoices", { headers })).json()) as Array<{ status: string; paymentTransactionId?: string }>;
    expect(invoices[0]!.status).toBe("OPEN");
    expect(invoices[0]!.paymentTransactionId).toBeUndefined();
  });

  test("pays in parts, applies a credit, and reopens when a payment is removed", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("partial");
    const json = { ...headers, "Content-Type": "application/json" };
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: json, body: JSON.stringify(body) });
    type Doc = { id: string; status: string; openBalance: number; paidAmount: number; payments: { transactionId: string; amount: number; reference?: string }[] };
    const customerId = await createCustomer(headers, "Jane Smith");
    const bank = (await findAccount(headers, "BANK"))!;
    const invoice = (await (await post("/api/invoices", { customerId, invoiceDate: "2026-03-01", dueDate: "2026-03-31", amount: 500 })).json()) as Doc;
    expect(invoice.openBalance).toBe(500);

    const part = (await (await post(`/api/invoices/${invoice.id}/pay`, { depositAccountId: bank.id, amount: 200 })).json()) as Doc;
    expect(part.status).toBe("OPEN");
    expect(part.openBalance).toBe(300);
    expect((await post(`/api/invoices/${invoice.id}/pay`, { depositAccountId: bank.id, amount: 301 })).status).toBe(400);
    expect((await app.request(`/api/invoices/${invoice.id}`, { method: "DELETE", headers })).status).toBe(409);

    // An unapplied payment of 400: only the 300 still owed can go to this invoice.
    const receivable = (await findAccount(headers, "ACCOUNTS_RECEIVABLE"))!;
    const draft = (await (
      await post("/api/transactions", {
        type: "RECEIVE_PAYMENT",
        transactionDate: "2026-03-10",
        payee: "Jane Smith",
        postings: [
          { accountId: bank.id, type: "DEBIT", amount: 400 },
          { accountId: receivable.id, type: "CREDIT", amount: 400 }
        ]
      })
    ).json()) as { id: string };
    await post(`/api/transactions/${draft.id}/post`, {});
    expect((await post(`/api/invoices/${invoice.id}/apply`, { paymentTransactionId: draft.id, amount: 301 })).status).toBe(400);
    const paid = (await (await post(`/api/invoices/${invoice.id}/apply`, { paymentTransactionId: draft.id, amount: 300, reference: "CHK-77" })).json()) as Doc;
    expect(paid.status).toBe("PAID");
    // The payment's reference number stays on the application; the earlier payment has none.
    expect(paid.payments.map((p) => p.reference)).toEqual([undefined, "CHK-77"]);
    expect(paid.openBalance).toBe(0);
    expect(paid.payments).toHaveLength(2);

    expect((await post(`/api/transactions/${draft.id}/void`, {})).status).toBe(200);
    const [after] = (await (await app.request("/api/invoices", { headers })).json()) as Doc[];
    expect(after!.status).toBe("OPEN");
    expect(after!.openBalance).toBe(300);
    expect(after!.payments).toHaveLength(1);
  });
});
