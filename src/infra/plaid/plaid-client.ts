import { PLAID_CLIENT_ID, PLAID_ENV, PLAID_SECRET } from "@/configuration";

export type PlaidAccount = { id: string; name: string; mask: string | null; type: string; subtype: string; currentBalance: number | null; availableBalance: number | null };
export type PlaidTransaction = { id: string; accountId: string; date: string; name: string; merchant: string | null; /** Plaid: positive = money out of the account. */ amount: number; pending: boolean };
export type SyncPage = { added: PlaidTransaction[]; modified: PlaidTransaction[]; removed: string[]; nextCursor: string; hasMore: boolean };

export interface PlaidClient {
  readonly configured: boolean;
  createLinkToken(userId: string, clientName: string): Promise<string>;
  exchangePublicToken(publicToken: string): Promise<{ accessToken: string; itemId: string }>;
  getAccounts(accessToken: string): Promise<PlaidAccount[]>;
  getInstitutionName(accessToken: string): Promise<string>;
  syncTransactions(accessToken: string, cursor: string | null): Promise<SyncPage>;
  removeItem(accessToken: string): Promise<void>;
}

type RawAccount = { account_id: string; name: string; mask?: string | null; type: string; subtype?: string | null; balances?: { current?: number | null; available?: number | null } };
type RawTransaction = { transaction_id: string; account_id: string; date: string; name: string; merchant_name?: string | null; amount: number; pending: boolean };

const account = (a: RawAccount): PlaidAccount => ({ id: a.account_id, name: a.name, mask: a.mask ?? null, type: a.type, subtype: a.subtype ?? "", currentBalance: a.balances?.current ?? null, availableBalance: a.balances?.available ?? null });
const transaction = (t: RawTransaction): PlaidTransaction => ({ id: t.transaction_id, accountId: t.account_id, date: t.date, name: t.name, merchant: t.merchant_name ?? null, amount: t.amount, pending: t.pending });

export function createPlaidClient(clientId: string | undefined, secret: string | undefined, env: string): PlaidClient {
  const base = env === "production" ? "https://production.plaid.com" : env === "development" ? "https://development.plaid.com" : "https://sandbox.plaid.com";
  async function call<T>(path: string, body: Record<string, unknown>): Promise<T> {
    if (!clientId || !secret) throw new Error("Bank feeds aren't set up on this server yet");
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_id: clientId, secret, ...body }) });
    const json = (await response.json().catch(() => ({}))) as T & { error_message?: string; error_code?: string };
    if (!response.ok) throw new Error(json.error_message ?? `Plaid answered ${response.status}`);
    return json;
  }
  return {
    configured: Boolean(clientId && secret),
    async createLinkToken(userId, clientName) {
      const r = await call<{ link_token: string }>("/link/token/create", { user: { client_user_id: userId }, client_name: clientName, products: ["transactions"], country_codes: ["US"], language: "en" });
      return r.link_token;
    },
    async exchangePublicToken(publicToken) {
      const r = await call<{ access_token: string; item_id: string }>("/item/public_token/exchange", { public_token: publicToken });
      return { accessToken: r.access_token, itemId: r.item_id };
    },
    async getAccounts(accessToken) {
      const r = await call<{ accounts: RawAccount[] }>("/accounts/get", { access_token: accessToken });
      return r.accounts.map(account);
    },
    async getInstitutionName(accessToken) {
      const item = await call<{ item: { institution_id?: string | null } }>("/item/get", { access_token: accessToken });
      if (!item.item.institution_id) return "";
      const r = await call<{ institution: { name: string } }>("/institutions/get_by_id", { institution_id: item.item.institution_id, country_codes: ["US"] });
      return r.institution.name;
    },
    async syncTransactions(accessToken, cursor) {
      const r = await call<{ added: RawTransaction[]; modified: RawTransaction[]; removed: Array<{ transaction_id: string }>; next_cursor: string; has_more: boolean }>("/transactions/sync", { access_token: accessToken, ...(cursor ? { cursor } : {}), count: 250 });
      return { added: r.added.map(transaction), modified: r.modified.map(transaction), removed: r.removed.map((x) => x.transaction_id), nextCursor: r.next_cursor, hasMore: r.has_more };
    },
    async removeItem(accessToken) {
      await call("/item/remove", { access_token: accessToken });
    }
  };
}

let client: PlaidClient = createPlaidClient(PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV);
export const getPlaidClient = (): PlaidClient => client;
/** Tests swap in a fake so nothing leaves the machine. */
export const setPlaidForTests = (next: PlaidClient | null): void => {
  client = next ?? createPlaidClient(PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV);
};
