import { z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";

import { createServiceContainer } from "@/application/create-service-container";
import type { AccountService } from "@/application/contracts";
import { WEB_APP_URL } from "@/configuration";
import { getLedgerName, getServices, getTenantId, getUserEmail } from "@/http/context";
import { openBalanceCents, recordNewPayment } from "@/http/document-payments";
import { findOrCreateAccountsReceivableAccount, postNewTransaction } from "@/http/routes/invoices";
import { createPostgresLedgerRepository } from "@/infra/beancount/postgres-repository";
import { getSql } from "@/infra/postgres/client";
import { getStripeClient, getWebhookSecret, verifyStripeSignature } from "@/infra/stripe/stripe-client";

const NOT_CONFIGURED = "Online payments aren't set up on this server yet";
const UNDEPOSITED_NAME = "Undeposited Funds";

const addressSchema = zod.object({ line1: zod.string().min(1).max(200), city: zod.string().min(1).max(100), state: zod.string().length(2), postalCode: zod.string().regex(/^\d{5}(-\d{4})?$/) });
const setupProfile = zod.object({
  legalName: zod.string().trim().min(1).max(200),
  dba: zod.string().max(200).optional(),
  businessType: zod.enum(["sole_proprietorship", "partnership", "llc", "corporation", "non_profit"]),
  industry: zod.string().max(200).optional(),
  email: zod.string().email().optional(),
  phone: zod.string().max(30).optional(),
  website: zod.string().max(300).optional(),
  address: addressSchema.optional(),
  owner: zod
    .object({
      firstName: zod.string().trim().min(1).max(100),
      lastName: zod.string().trim().min(1).max(100),
      dob: zod.string().regex(/^\d{2}\/\d{2}\/\d{4}$/).optional(),
      ssnLast4: zod.string().regex(/^\d{4}$/).optional(),
      phone: zod.string().max(30).optional(),
      address: addressSchema.optional()
    })
    .optional()
});

const invoiceParam = zod.object({ invoiceId: zod.string().uuid() });

type AccountRow = { ledger_id: string; stripe_account_id: string; charges_enabled: boolean; payouts_enabled: boolean; details_submitted: boolean };

/** Where a received card payment is held until it is deposited: the "Undeposited Funds" account, created on first use. */
async function findOrCreateUndepositedFunds(accountService: AccountService): Promise<string> {
  const accounts = await accountService.listAccounts();
  const existing = accounts.find((a) => a.name === UNDEPOSITED_NAME);
  if (existing) return existing.id;
  const taken = new Set(accounts.map((a) => a.code));
  let code = 1090;
  while (taken.has(String(code))) code += 1;
  const created = await accountService.createAccount({ code: String(code), name: UNDEPOSITED_NAME, category: "OTHER_CURRENT_ASSET", currency: "USD" });
  return created.id;
}

/** Records money that Stripe collected for an invoice: the receipt entry, then the application to the invoice. */
export async function recordCardPayment(context: Context, invoiceId: string, amountCents: number, reference: string): Promise<{ transactionId: string; appliedCents: number }> {
  const sql = getSql();
  const rows = await sql`
    select i.invoice_number, i.memo, i.amount, c.name as customer_name
    from invoices i join customers c on c.id = i.customer_id where i.id = ${invoiceId} limit 1`;
  if (rows.length === 0) throw new Error(`No invoice '${invoiceId}'`);
  const invoice = rows[0] as { invoice_number: string | null; memo: string | null; amount: string; customer_name: string };
  const { accountService, transactionService } = getServices(context);
  const posted = await postNewTransaction(transactionService, {
    type: "RECEIVE_PAYMENT",
    transactionDate: new Date().toISOString().slice(0, 10),
    memo: `Card payment ${reference}`,
    payee: invoice.customer_name,
    referenceNumber: invoice.invoice_number ?? undefined,
    postings: [
      { accountId: await findOrCreateUndepositedFunds(accountService), type: "DEBIT", amount: amountCents / 100 },
      { accountId: await findOrCreateAccountsReceivableAccount(accountService), type: "CREDIT", amount: amountCents / 100 }
    ]
  });
  // If the invoice was settled some other way meanwhile, only what is still open is applied; the rest stays an unapplied payment.
  const applied = Math.max(0, Math.min(amountCents, await openBalanceCents("invoice", invoiceId, invoice.amount)));
  if (applied > 0) await recordNewPayment(context, "invoice", invoiceId, posted.id, applied / 100);
  return { transactionId: posted.id, appliedCents: applied };
}

export function paymentRoutes(app: OpenAPIHono): void {
  async function ledgerIdFor(tenantId: string, ledgerName: string): Promise<string | null> {
    const rows = await getSql()`select id from ledgers where tenant_id = ${tenantId} and name = ${ledgerName} limit 1`;
    return rows.length > 0 ? (rows[0] as { id: string }).id : null;
  }
  async function accountFor(ledgerId: string): Promise<AccountRow | null> {
    const rows = await getSql()`select ledger_id, stripe_account_id, charges_enabled, payouts_enabled, details_submitted from payment_accounts where ledger_id = ${ledgerId}`;
    return (rows[0] as AccountRow | undefined) ?? null;
  }
  async function saveFlags(ledgerId: string, flags: { chargesEnabled: boolean; payoutsEnabled: boolean; detailsSubmitted: boolean }) {
    await getSql()`update payment_accounts set charges_enabled = ${flags.chargesEnabled}, payouts_enabled = ${flags.payoutsEnabled}, details_submitted = ${flags.detailsSubmitted}, updated_at = now() where ledger_id = ${ledgerId}`;
  }
  const noCompany = (context: Context) => context.json({ error: { message: "No active company for this request" } }, 404);

  app.get("/api/payments/status", async (context) => {
    const stripe = getStripeClient();
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return noCompany(context);
    let account = await accountFor(ledgerId);
    if (account && stripe.configured) {
      try {
        const fresh = await stripe.getConnectedAccount(account.stripe_account_id);
        await saveFlags(ledgerId, fresh);
        account = { ...account, charges_enabled: fresh.chargesEnabled, payouts_enabled: fresh.payoutsEnabled, details_submitted: fresh.detailsSubmitted };
      } catch {
        // Stripe is unreachable: show what was last saved.
      }
    }
    return context.json({ platformConfigured: stripe.configured, connected: Boolean(account), chargesEnabled: account?.charges_enabled ?? false, payoutsEnabled: account?.payouts_enabled ?? false, detailsSubmitted: account?.details_submitted ?? false }, 200);
  });

  app.post("/api/payments/connect", async (context) => {
    const stripe = getStripeClient();
    if (!stripe.configured) return context.json({ error: { message: NOT_CONFIGURED } }, 503);
    const ledgerName = getLedgerName(context);
    const ledgerId = await ledgerIdFor(getTenantId(context), ledgerName);
    if (!ledgerId) return noCompany(context);
    // The setup form sends its answers; the old one-click start sends nothing. They only matter when the account is first created.
    const raw = await context.req.json().catch(() => null);
    const parsedProfile = raw && typeof raw === "object" && "profile" in raw ? setupProfile.safeParse((raw as { profile: unknown }).profile) : null;
    if (parsedProfile && !parsedProfile.success) return context.json({ error: { message: parsedProfile.error.issues[0]?.message ?? "Check the details you entered" } }, 400);
    try {
      let account = await accountFor(ledgerId);
      if (!account) {
        const created = await stripe.createConnectedAccount({ email: getUserEmail(context) ?? undefined, companyName: ledgerName, profile: parsedProfile?.data });
        await getSql()`insert into payment_accounts (ledger_id, stripe_account_id) values (${ledgerId}, ${created.id}) on conflict (ledger_id) do nothing`;
        account = (await accountFor(ledgerId))!;
      }
      const back = `${WEB_APP_URL}/all-apps/sales-get-paid/payouts`;
      const url = await stripe.createOnboardingLink(account.stripe_account_id, `${back}?connected=1`, `${back}?refresh=1`);
      return context.json({ url }, 200);
    } catch (error) {
      return context.json({ error: { message: error instanceof Error ? error.message : "Could not reach Stripe" } }, 502);
    }
  });

  app.get("/api/payments/payouts", async (context) => {
    const stripe = getStripeClient();
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return noCompany(context);
    const account = await accountFor(ledgerId);
    if (!account) return context.json({ error: { message: "Connect your Stripe account first" } }, 409);
    try {
      const [payouts, balance] = await Promise.all([stripe.listPayouts(account.stripe_account_id), stripe.getBalance(account.stripe_account_id)]);
      return context.json({ payouts, balance }, 200);
    } catch (error) {
      return context.json({ error: { message: error instanceof Error ? error.message : "Could not reach Stripe" } }, 502);
    }
  });

  app.get("/api/invoices/:invoiceId/payment-links", async (context) => {
    const parsed = invoiceParam.safeParse({ invoiceId: context.req.param("invoiceId") });
    if (!parsed.success) return context.json({ error: { message: "Invalid invoice id" } }, 400);
    const rows = await getSql()`
      select pl.id, pl.url, pl.amount, pl.status, pl.created_at, pl.paid_at
      from payment_links pl join ledgers l on l.id = pl.ledger_id
      where pl.invoice_id = ${parsed.data.invoiceId} and l.tenant_id = ${getTenantId(context)} order by pl.created_at desc`;
    return context.json(
      rows.map((r: unknown) => {
        const row = r as { id: string; url: string; amount: string; status: string; created_at: Date; paid_at: Date | null };
        return { id: row.id, url: row.url, amount: Number(row.amount), status: row.status, createdAt: row.created_at.toISOString(), paidAt: row.paid_at?.toISOString() };
      }),
      200
    );
  });

  app.post("/api/invoices/:invoiceId/payment-link", async (context) => {
    const parsed = invoiceParam.safeParse({ invoiceId: context.req.param("invoiceId") });
    if (!parsed.success) return context.json({ error: { message: "Invalid invoice id" } }, 400);
    const { invoiceId } = parsed.data;
    const stripe = getStripeClient();
    if (!stripe.configured) return context.json({ error: { message: NOT_CONFIGURED } }, 503);
    const sql = getSql();
    const ledgerId = await ledgerIdFor(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return noCompany(context);
    const account = await accountFor(ledgerId);
    if (!account?.charges_enabled) return context.json({ error: { message: "Finish connecting your Stripe account before creating payment links" } }, 409);

    const rows = await sql`
      select i.id, i.invoice_number, i.amount, i.status, c.name as customer_name, c.email as customer_email
      from invoices i join customers c on c.id = i.customer_id where i.id = ${invoiceId} and i.ledger_id = ${ledgerId} limit 1`;
    if (rows.length === 0) return context.json({ error: { message: `No invoice '${invoiceId}' for this company` } }, 404);
    const invoice = rows[0] as { invoice_number: string | null; amount: string; status: string; customer_name: string; customer_email: string | null };
    if (invoice.status !== "OPEN") return context.json({ error: { message: `This invoice is ${invoice.status.toLowerCase()}, not open` } }, 409);
    const open = await openBalanceCents("invoice", invoiceId, invoice.amount);
    if (open <= 0) return context.json({ error: { message: "This invoice has nothing left to pay" } }, 409);

    const existing = await sql`select id, url from payment_links where invoice_id = ${invoiceId} and status = 'OPEN' and round(amount * 100) = ${open} order by created_at desc limit 1`;
    if (existing.length > 0) return context.json({ url: (existing[0] as { url: string }).url, amount: open / 100, reused: true }, 200);

    try {
      const label = invoice.invoice_number ? `Invoice ${invoice.invoice_number}` : "Invoice";
      const session = await stripe.createCheckoutSession({
        accountId: account.stripe_account_id,
        amountCents: open,
        currency: "usd",
        description: `${label} for ${invoice.customer_name}`,
        customerEmail: invoice.customer_email ?? undefined,
        metadata: { invoice_id: invoiceId, ledger_id: ledgerId },
        successUrl: `${WEB_APP_URL}/pay/thanks`,
        cancelUrl: `${WEB_APP_URL}/pay/cancelled`
      });
      await sql`insert into payment_links (ledger_id, invoice_id, stripe_session_id, url, amount) values (${ledgerId}, ${invoiceId}, ${session.id}, ${session.url}, ${open / 100})`;
      return context.json({ url: session.url, amount: open / 100, reused: false }, 200);
    } catch (error) {
      return context.json({ error: { message: error instanceof Error ? error.message : "Could not reach Stripe" } }, 502);
    }
  });

  // Stripe calls this itself: no login, so the signature is the only proof it is really Stripe.
  app.post("/api/webhooks/stripe", async (context) => {
    const raw = await context.req.text();
    if (!verifyStripeSignature(raw, context.req.header("Stripe-Signature"), getWebhookSecret())) {
      return context.json({ error: { message: "Invalid signature" } }, 400);
    }
    const event = JSON.parse(raw) as { id: string; type: string; data: { object: Record<string, unknown> } };
    const sql = getSql();
    const fresh = await sql`insert into stripe_events (id, type) values (${event.id}, ${event.type}) on conflict (id) do nothing returning id`;
    if (fresh.length === 0) return context.json({ received: true, duplicate: true }, 200);

    try {
      if (event.type === "account.updated") {
        const a = event.data.object as { id: string; charges_enabled?: boolean; payouts_enabled?: boolean; details_submitted?: boolean };
        await sql`update payment_accounts set charges_enabled = ${Boolean(a.charges_enabled)}, payouts_enabled = ${Boolean(a.payouts_enabled)}, details_submitted = ${Boolean(a.details_submitted)}, updated_at = now() where stripe_account_id = ${a.id}`;
      } else if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
        const session = event.data.object as { id: string; payment_status?: string; amount_total?: number };
        if (session.payment_status === "paid" && typeof session.amount_total === "number") {
          const rows = await sql`
            select pl.id, pl.invoice_id, pl.status, l.name as ledger_name, l.tenant_id, t.name as tenant_name
            from payment_links pl join ledgers l on l.id = pl.ledger_id join tenants t on t.id = l.tenant_id
            where pl.stripe_session_id = ${session.id} limit 1`;
          const link = rows[0] as { id: string; invoice_id: string; status: string; ledger_name: string; tenant_id: string; tenant_name: string } | undefined;
          if (link && link.status !== "PAID") {
            const repository = createPostgresLedgerRepository(sql, link.ledger_name, link.tenant_name, link.tenant_id);
            await repository.load();
            // The webhook has no login, so it scopes the request to the company that owns the link, the way the auth middleware does.
            const scope = context as unknown as { set(key: string, value: unknown): void };
            scope.set("tenantId", link.tenant_id);
            scope.set("ledgerName", link.ledger_name);
            scope.set("services", createServiceContainer(repository));
            await recordCardPayment(context, link.invoice_id, session.amount_total, session.id);
            await sql`update payment_links set status = 'PAID', paid_at = now() where id = ${link.id}`;
          }
        }
      } else if (event.type === "checkout.session.expired") {
        await sql`update payment_links set status = 'EXPIRED' where stripe_session_id = ${(event.data.object as { id: string }).id} and status = 'OPEN'`;
      }
      return context.json({ received: true }, 200);
    } catch (error) {
      // Let Stripe retry: forget the event so the retry is processed.
      await sql`delete from stripe_events where id = ${event.id}`;
      console.error("[stripe webhook]", error instanceof Error ? error.message : error);
      return context.json({ error: { message: "Could not process this event" } }, 500);
    }
  });
}
