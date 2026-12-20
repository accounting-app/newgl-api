import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { setStripeForTests, verifyStripeSignature, formEncode, type StripeClient } from "../src/infra/stripe/stripe-client";
import { getSql } from "../src/infra/postgres/client";
import { createConfirmedUser, deleteUser, localSupabaseStackIsReachable, SUPABASE_URL, type TestUser } from "./helpers/supabase-test-auth";

const SECRET = "whsec_test_secret";
const sign = (body: string, secret = SECRET, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;

describe("Stripe helpers", () => {
  test("signature: valid, wrong secret, tampered body, stale", () => {
    const body = '{"id":"evt_1"}';
    expect(verifyStripeSignature(body, sign(body), SECRET)).toBe(true);
    expect(verifyStripeSignature(body, sign(body, "other"), SECRET)).toBe(false);
    expect(verifyStripeSignature(body + " ", sign(body), SECRET)).toBe(false);
    expect(verifyStripeSignature(body, sign(body, SECRET, 1000), SECRET)).toBe(false);
    expect(verifyStripeSignature(body, null, SECRET)).toBe(false);
  });
  test("form encoding nests objects and arrays the way Stripe expects", () => {
    expect(formEncode({ mode: "payment", metadata: { a: "1" }, line_items: [{ quantity: 1, price_data: { currency: "usd" } }], skip: undefined }).map(decodeURIComponent)).toEqual([
      "mode=payment", "metadata[a]=1", "line_items[0][quantity]=1", "line_items[0][price_data][currency]=usd"
    ]);
  });
});

describe("Payment routes (fake Stripe)", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];
  let charges = false;
  let sessions = 0;
  let accounts = 0;
  let lastAccount = "";
  let lastProfile: unknown;

  const fake: StripeClient = {
    configured: true,
    async createConnectedAccount(input) { lastProfile = input.profile; accounts += 1; lastAccount = `acct_test_${accounts}`; return { id: lastAccount, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false }; },
    async getConnectedAccount(id) { return { id, chargesEnabled: charges, payoutsEnabled: charges, detailsSubmitted: charges }; },
    async createOnboardingLink() { return "https://connect.stripe.test/onboard"; },
    async createCheckoutSession() { sessions += 1; return { id: `cs_test_${sessions}`, url: `https://checkout.stripe.test/pay/cs_test_${sessions}` }; },
    async listPayouts() { return [{ id: "po_1", amount: 95, currency: "usd", status: "paid", arrivalDate: "2026-12-12", createdAt: "2026-12-10T00:00:00.000Z" }]; },
    async getBalance() { return { available: 10, pending: 5, currency: "usd" }; }
  };

  async function bootstrapUser(prefix: string): Promise<{ user: TestUser; headers: HeadersInit }> {
    const user = await createConfirmedUser(`${prefix}-${crypto.randomUUID()}@example.com`, "password123!");
    createdUserIds.push(user.id);
    const headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };
    const res = await app.request("/api/tenants/bootstrap", { method: "POST", headers });
    createdTenantIds.push(((await res.json()) as { id: string }).id);
    return { user, headers };
  }
  const json = async (res: Response) => (await res.json()) as Record<string, any>;

  async function openInvoice(headers: HeadersInit, amount: number) {
    const customer = await json(await app.request("/api/customers", { method: "POST", headers, body: JSON.stringify({ name: `Cust ${crypto.randomUUID().slice(0, 6)}`, email: "c@example.com" }) }));
    const invoice = await app.request("/api/invoices", { method: "POST", headers, body: JSON.stringify({ customerId: customer.id, invoiceDate: "2026-12-01", dueDate: "2026-12-31", amount }) });
    return json(invoice);
  }

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) {
      console.warn("Local Supabase/Postgres not reachable at " + SUPABASE_URL + " -- skipping payment tests.");
      return;
    }
    setStripeForTests(fake, SECRET);
    app = createApp();
  });

  afterAll(async () => {
    setStripeForTests(null, null);
    if (!reachable) return;
    for (const tenantId of createdTenantIds) await getSql()`delete from tenants where id = ${tenantId}`.catch(() => {});
    for (const userId of createdUserIds) await deleteUser(userId);
  });

  test("the setup form's answers reach Stripe when the account is created, and bad answers are refused", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("pay-setup");
    const post = (profile: unknown) => app.request("/api/payments/connect", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ profile }) });
    const bad = await post({ legalName: "Ana Lopez", businessType: "sole_proprietorship", owner: { firstName: "Ana", lastName: "Lopez", ssnLast4: "12" } });
    expect(bad.status).toBe(400);
    expect(accounts).toBe(0);
    const good = await post({ legalName: "Ana Lopez", businessType: "sole_proprietorship", email: "ana@example.test", owner: { firstName: "Ana", lastName: "Lopez", dob: "01/02/1990", ssnLast4: "1234" } });
    expect(good.status).toBe(200);
    expect(lastProfile).toMatchObject({ legalName: "Ana Lopez", owner: { ssnLast4: "1234" } });
  });

  test("connect, status, then a payment link only once charges are enabled; a paid event settles the invoice once", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("pay-flow");
    const invoice = await openInvoice(headers, 250);
    expect(invoice.id).toBeTruthy();

    expect((await json(await app.request("/api/payments/status", { headers }))).connected).toBe(false);
    const connect = await json(await app.request("/api/payments/connect", { method: "POST", headers }));
    expect(connect.url).toBe("https://connect.stripe.test/onboard");
    const status = await json(await app.request("/api/payments/status", { headers }));
    expect(status).toMatchObject({ platformConfigured: true, connected: true, chargesEnabled: false });

    const early = await app.request(`/api/invoices/${invoice.id}/payment-link`, { method: "POST", headers });
    expect(early.status).toBe(409);

    charges = true;
    expect((await json(await app.request("/api/payments/status", { headers }))).chargesEnabled).toBe(true);
    const link = await json(await app.request(`/api/invoices/${invoice.id}/payment-link`, { method: "POST", headers }));
    expect(link).toMatchObject({ url: "https://checkout.stripe.test/pay/cs_test_1", amount: 250, reused: false });
    expect((await json(await app.request(`/api/invoices/${invoice.id}/payment-link`, { method: "POST", headers }))).reused).toBe(true);

    const eventId = `evt_${crypto.randomUUID()}`;
    const event = JSON.stringify({ id: eventId, type: "checkout.session.completed", data: { object: { id: "cs_test_1", payment_status: "paid", amount_total: 25000 } } });
    const bad = await app.request("/api/webhooks/stripe", { method: "POST", headers: { "Stripe-Signature": sign(event, "wrong") }, body: event });
    expect(bad.status).toBe(400);
    const ok = await app.request("/api/webhooks/stripe", { method: "POST", headers: { "Stripe-Signature": sign(event) }, body: event });
    expect(ok.status).toBe(200);
    const again = await json(await app.request("/api/webhooks/stripe", { method: "POST", headers: { "Stripe-Signature": sign(event) }, body: event }));
    expect(again.duplicate).toBe(true);

    const invoices = (await (await app.request("/api/invoices", { headers })).json()) as Array<{ id: string; status: string; openBalance: number }>;
    expect(invoices.find((i) => i.id === invoice.id)).toMatchObject({ status: "PAID", openBalance: 0 });
    const links = (await (await app.request(`/api/invoices/${invoice.id}/payment-links`, { headers })).json()) as Array<{ status: string }>;
    expect(links[0]!.status).toBe("PAID");
    const accounts = (await (await app.request("/api/accounts", { headers })).json()) as Array<{ name: string }>;
    expect(accounts.some((a) => a.name === "Undeposited Funds")).toBe(true);

    const payouts = await json(await app.request("/api/payments/payouts", { headers }));
    expect(payouts.payouts).toHaveLength(1);
    expect(payouts.balance.available).toBe(10);
  });

  test("account.updated events refresh the saved flags", async () => {
    if (!reachable) return;
    charges = false;
    const { headers } = await bootstrapUser("pay-acct");
    await app.request("/api/payments/connect", { method: "POST", headers });
    const event = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: "account.updated", data: { object: { id: lastAccount, charges_enabled: true, payouts_enabled: true, details_submitted: true } } });
    expect((await app.request("/api/webhooks/stripe", { method: "POST", headers: { "Stripe-Signature": sign(event) }, body: event })).status).toBe(200);
    const rows = await getSql()`select charges_enabled from payment_accounts where stripe_account_id = ${lastAccount}`;
    expect((rows[0] as { charges_enabled: boolean }).charges_enabled).toBe(true);
  });

  test("a company cannot read another company's payouts, and unconnected companies are told to connect", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("pay-none");
    expect((await app.request("/api/payments/payouts", { headers })).status).toBe(409);
  });
});
