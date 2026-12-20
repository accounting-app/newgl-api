import { createHmac, timingSafeEqual } from "node:crypto";

import { STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET } from "@/configuration";

export type ConnectedAccount = { id: string; chargesEnabled: boolean; payoutsEnabled: boolean; detailsSubmitted: boolean };
/** What the "Set up online payments" form collects. Stripe pre-fills its own page with it; the SSN digits are passed straight through and never stored. */
export type PaymentSetupProfile = {
  legalName: string;
  dba?: string;
  businessType: "sole_proprietorship" | "partnership" | "llc" | "corporation" | "non_profit";
  industry?: string;
  email?: string;
  phone?: string;
  website?: string;
  address?: { line1: string; city: string; state: string; postalCode: string };
  owner?: { firstName: string; lastName: string; dob?: string; ssnLast4?: string; phone?: string; address?: { line1: string; city: string; state: string; postalCode: string } };
};
export type CheckoutSession = { id: string; url: string };
export type Payout = { id: string; amount: number; currency: string; status: string; arrivalDate: string; createdAt: string };
export type StripeBalance = { available: number; pending: number; currency: string };

export interface StripeClient {
  /** False without STRIPE_SECRET_KEY: nothing can be created. */
  readonly configured: boolean;
  createConnectedAccount(input: { email?: string; companyName?: string; profile?: PaymentSetupProfile }): Promise<ConnectedAccount>;
  getConnectedAccount(accountId: string): Promise<ConnectedAccount>;
  createOnboardingLink(accountId: string, returnUrl: string, refreshUrl: string): Promise<string>;
  createCheckoutSession(input: {
    accountId: string;
    amountCents: number;
    currency: string;
    description: string;
    customerEmail?: string;
    metadata: Record<string, string>;
    successUrl: string;
    cancelUrl: string;
  }): Promise<CheckoutSession>;
  listPayouts(accountId: string): Promise<Payout[]>;
  getBalance(accountId: string): Promise<StripeBalance>;
}

const fromStripeAccount = (a: { id: string; charges_enabled?: boolean; payouts_enabled?: boolean; details_submitted?: boolean }): ConnectedAccount => ({
  id: a.id,
  chargesEnabled: Boolean(a.charges_enabled),
  payoutsEnabled: Boolean(a.payouts_enabled),
  detailsSubmitted: Boolean(a.details_submitted)
});

/** Stripe wants form-encoded bodies with bracketed keys: {a: {b: 1}} -> a[b]=1. */
export function formEncode(value: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(value).flatMap(([key, v]) => {
    const name = prefix ? `${prefix}[${key}]` : key;
    if (v === undefined || v === null) return [];
    if (typeof v === "object" && !Array.isArray(v)) return formEncode(v as Record<string, unknown>, name);
    if (Array.isArray(v)) return v.flatMap((item, i) => (typeof item === "object" ? formEncode(item as Record<string, unknown>, `${name}[${i}]`) : [`${encodeURIComponent(`${name}[${i}]`)}=${encodeURIComponent(String(item))}`]));
    return [`${encodeURIComponent(name)}=${encodeURIComponent(String(v))}`];
  });
}

export function createStripeClient(secretKey: string | undefined): StripeClient {
  async function call<T>(method: "GET" | "POST", path: string, body?: Record<string, unknown>, accountId?: string): Promise<T> {
    if (!secretKey) throw new Error("Online payments aren't set up on this server yet");
    const query = method === "GET" && body ? `?${formEncode(body).join("&")}` : "";
    const response = await fetch(`https://api.stripe.com/v1${path}${query}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(accountId ? { "Stripe-Account": accountId } : {})
      },
      body: method === "POST" && body ? formEncode(body).join("&") : undefined
    });
    const json = (await response.json().catch(() => ({}))) as T & { error?: { message?: string } };
    if (!response.ok) throw new Error(json.error?.message ?? `Stripe answered ${response.status}`);
    return json;
  }

  return {
    configured: Boolean(secretKey),
    async createConnectedAccount({ email, companyName, profile }) {
      const addr = (x?: { line1: string; city: string; state: string; postalCode: string }) => (x ? { line1: x.line1, city: x.city, state: x.state, postal_code: x.postalCode, country: "US" } : undefined);
      const dob = profile?.owner?.dob ? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(profile.owner.dob) : null;
      const soleProp = profile?.businessType === "sole_proprietorship";
      const account = await call<Parameters<typeof fromStripeAccount>[0]>("POST", "/accounts", {
        type: "express",
        country: "US",
        email: profile?.email ?? email,
        business_type: !profile ? undefined : soleProp ? "individual" : profile.businessType === "non_profit" ? "non_profit" : "company",
        business_profile: profile
          ? { name: profile.dba || profile.legalName, url: profile.website || undefined, product_description: profile.industry || undefined, support_phone: profile.phone || undefined }
          : companyName
            ? { name: companyName }
            : undefined,
        company: profile && !soleProp ? { name: profile.legalName, phone: profile.phone || undefined, address: addr(profile.address) } : undefined,
        individual: profile?.owner
          ? {
              first_name: profile.owner.firstName,
              last_name: profile.owner.lastName,
              phone: profile.owner.phone || undefined,
              email: profile.email,
              ssn_last_4: profile.owner.ssnLast4 || undefined,
              dob: dob ? { month: Number(dob[1]), day: Number(dob[2]), year: Number(dob[3]) } : undefined,
              address: addr(profile.owner.address ?? profile.address)
            }
          : undefined,
        capabilities: { card_payments: { requested: true }, transfers: { requested: true } }
      });
      return fromStripeAccount(account);
    },
    async getConnectedAccount(accountId) {
      return fromStripeAccount(await call("GET", `/accounts/${accountId}`));
    },
    async createOnboardingLink(accountId, returnUrl, refreshUrl) {
      const link = await call<{ url: string }>("POST", "/account_links", { account: accountId, return_url: returnUrl, refresh_url: refreshUrl, type: "account_onboarding" });
      return link.url;
    },
    async createCheckoutSession(input) {
      const session = await call<{ id: string; url: string }>(
        "POST",
        "/checkout/sessions",
        {
          mode: "payment",
          success_url: input.successUrl,
          cancel_url: input.cancelUrl,
          customer_email: input.customerEmail,
          line_items: [{ quantity: 1, price_data: { currency: input.currency, unit_amount: input.amountCents, product_data: { name: input.description } } }],
          metadata: input.metadata,
          payment_intent_data: { metadata: input.metadata }
        },
        input.accountId
      );
      return { id: session.id, url: session.url };
    },
    async listPayouts(accountId) {
      const list = await call<{ data: Array<{ id: string; amount: number; currency: string; status: string; arrival_date: number; created: number }> }>("GET", "/payouts", { limit: 50 }, accountId);
      return list.data.map((p) => ({ id: p.id, amount: p.amount / 100, currency: p.currency, status: p.status, arrivalDate: new Date(p.arrival_date * 1000).toISOString().slice(0, 10), createdAt: new Date(p.created * 1000).toISOString() }));
    },
    async getBalance(accountId) {
      const b = await call<{ available: Array<{ amount: number; currency: string }>; pending: Array<{ amount: number; currency: string }> }>("GET", "/balance", undefined, accountId);
      const sum = (rows: Array<{ amount: number }>) => rows.reduce((total, r) => total + r.amount, 0) / 100;
      return { available: sum(b.available), pending: sum(b.pending), currency: b.available[0]?.currency ?? b.pending[0]?.currency ?? "usd" };
    }
  };
}

/** Stripe signs "<timestamp>.<body>" with HMAC-SHA256; accept v1 signatures within five minutes. */
export function verifyStripeSignature(rawBody: string, header: string | null | undefined, secret: string, nowSeconds = Math.floor(Date.now() / 1000), toleranceSeconds = 300): boolean {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("=") as [string, string]);
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isFinite(timestamp) || signatures.length === 0 || Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return signatures.some((s) => s.length === expected.length && timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

let client: StripeClient = createStripeClient(STRIPE_SECRET_KEY);
export const getStripeClient = (): StripeClient => client;
export const getWebhookSecret = (): string => webhookSecretOverride ?? STRIPE_WEBHOOK_SECRET ?? "";
let webhookSecretOverride: string | null = null;
/** Tests swap in a fake client and a known webhook secret. */
export const setStripeForTests = (next: StripeClient | null, webhookSecret: string | null = null): void => {
  client = next ?? createStripeClient(STRIPE_SECRET_KEY);
  webhookSecretOverride = webhookSecret;
};
