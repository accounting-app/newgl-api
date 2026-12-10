import { z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";

import { getLedgerName, getServices, getTenantId } from "@/http/context";
import { getSql } from "@/infra/postgres/client";
import { getPlaidClient } from "@/infra/plaid/plaid-client";
import { openSecret, sealSecret } from "@/shared/utils/secret-box";

// Read at call time so tests (and a restart-free secret change) see the current value.
const tokenKey = () => process.env.BANK_TOKEN_ENCRYPTION_KEY;
const NOT_CONFIGURED = "Bank feeds aren't set up on this server yet";
const idParam = zod.string().uuid();

type LinkRow = { id: string; ledger_id: string; access_token_cipher: string; institution_name: string; sync_cursor: string | null; needs_attention: boolean };
type AccountRow = { id: string; link_id: string; name: string; mask: string | null; account_type: string; account_subtype: string; ledger_account_id: string | null; current_balance: string | null; available_balance: string | null; balance_at: Date | null };

const num = (value: string | null) => (value === null ? null : Number(value));

/** Bring one link up to date: new bank lines in, balances refreshed. Pending lines are skipped until the bank posts them. */
export async function syncLink(link: LinkRow): Promise<{ added: number; removed: number }> {
  const plaid = getPlaidClient();
  const sql = getSql();
  const token = openSecret(link.access_token_cipher, tokenKey());
  const accounts = (await sql`select id, plaid_account_id from bank_link_accounts where link_id = ${link.id}`) as unknown as Array<{ id: string; plaid_account_id: string }>;
  const byPlaid = new Map(accounts.map((a) => [a.plaid_account_id, a.id]));
  let cursor = link.sync_cursor;
  let added = 0;
  let removed = 0;
  try {
    for (let hasMore = true; hasMore; ) {
      const page = await plaid.syncTransactions(token, cursor);
      for (const t of page.added) {
        const accountId = byPlaid.get(t.accountId);
        if (!accountId || t.pending) continue;
        const done = await sql`
          insert into bank_feed_lines (ledger_id, link_account_id, plaid_transaction_id, line_date, name, merchant, amount)
          values (${link.ledger_id}, ${accountId}, ${t.id}, ${t.date}, ${t.name}, ${t.merchant}, ${t.amount})
          on conflict (plaid_transaction_id) do nothing returning id`;
        added += done.length;
      }
      for (const t of page.modified) {
        if (t.pending) continue;
        await sql`update bank_feed_lines set line_date = ${t.date}, name = ${t.name}, merchant = ${t.merchant}, amount = ${t.amount} where plaid_transaction_id = ${t.id} and not delivered`;
      }
      for (const id of page.removed) {
        const gone = await sql`update bank_feed_lines set removed = true where plaid_transaction_id = ${id} and not delivered returning id`;
        removed += gone.length;
      }
      cursor = page.nextCursor;
      hasMore = page.hasMore;
    }
    for (const a of await plaid.getAccounts(token)) {
      await sql`update bank_link_accounts set current_balance = ${a.currentBalance}, available_balance = ${a.availableBalance}, balance_at = now() where plaid_account_id = ${a.id}`;
    }
    await sql`update bank_links set sync_cursor = ${cursor}, needs_attention = false where id = ${link.id}`;
  } catch (error) {
    await sql`update bank_links set needs_attention = true where id = ${link.id}`;
    throw error;
  }
  return { added, removed };
}

export function bankFeedRoutes(app: OpenAPIHono): void {
  async function ledgerIdFor(context: Context): Promise<string | null> {
    const rows = await getSql()`select id from ledgers where tenant_id = ${getTenantId(context)} and name = ${getLedgerName(context)} limit 1`;
    return rows.length > 0 ? (rows[0] as { id: string }).id : null;
  }
  const noCompany = (context: Context) => context.json({ error: { message: "No active company for this request" } }, 404);
  const fail = (context: Context, error: unknown) => context.json({ error: { message: error instanceof Error ? error.message : "Could not reach the bank service" } }, 502);

  async function linksFor(ledgerId: string) {
    const sql = getSql();
    const links = (await sql`select id, ledger_id, access_token_cipher, institution_name, sync_cursor, needs_attention from bank_links where ledger_id = ${ledgerId} order by created_at`) as unknown as LinkRow[];
    const accounts = links.length
      ? ((await sql`select id, link_id, name, mask, account_type, account_subtype, ledger_account_id, current_balance, available_balance, balance_at from bank_link_accounts where link_id in ${sql(links.map((l) => l.id))} order by name`) as unknown as AccountRow[])
      : [];
    return { links, accounts };
  }

  app.get("/api/bank-feeds/status", async (context) => {
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return noCompany(context);
    const { links, accounts } = await linksFor(ledgerId);
    return context.json(
      {
        configured: getPlaidClient().configured && Boolean(tokenKey()),
        links: links.map((l) => ({
          id: l.id,
          institution: l.institution_name,
          needsAttention: l.needs_attention,
          accounts: accounts.filter((a) => a.link_id === l.id).map((a) => ({ id: a.id, name: a.name, mask: a.mask ?? undefined, type: a.account_subtype || a.account_type, ledgerAccountId: a.ledger_account_id ?? undefined, balance: num(a.current_balance) ?? undefined, balanceAt: a.balance_at?.toISOString() }))
        }))
      },
      200
    );
  });

  app.post("/api/bank-feeds/link-token", async (context) => {
    const plaid = getPlaidClient();
    if (!plaid.configured || !tokenKey()) return context.json({ error: { message: NOT_CONFIGURED } }, 503);
    try {
      return context.json({ linkToken: await plaid.createLinkToken(getTenantId(context), getLedgerName(context)) }, 200);
    } catch (error) {
      return fail(context, error);
    }
  });

  app.post("/api/bank-feeds/exchange", async (context) => {
    const plaid = getPlaidClient();
    if (!plaid.configured || !tokenKey()) return context.json({ error: { message: NOT_CONFIGURED } }, 503);
    const parsed = zod.object({ publicToken: zod.string().min(10).max(500) }).safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) return context.json({ error: { message: "A public token is required" } }, 400);
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return noCompany(context);
    const sql = getSql();
    try {
      const { accessToken, itemId } = await plaid.exchangePublicToken(parsed.data.publicToken);
      const institution = await plaid.getInstitutionName(accessToken).catch(() => "");
      const [link] = (await sql`
        insert into bank_links (ledger_id, plaid_item_id, access_token_cipher, institution_name)
        values (${ledgerId}, ${itemId}, ${sealSecret(accessToken, tokenKey())}, ${institution})
        on conflict (plaid_item_id) do update set needs_attention = false returning id, ledger_id, access_token_cipher, institution_name, sync_cursor, needs_attention`) as unknown as LinkRow[];
      for (const a of await plaid.getAccounts(accessToken)) {
        await sql`
          insert into bank_link_accounts (link_id, plaid_account_id, name, mask, account_type, account_subtype, current_balance, available_balance, balance_at)
          values (${link!.id}, ${a.id}, ${a.name}, ${a.mask}, ${a.type}, ${a.subtype}, ${a.currentBalance}, ${a.availableBalance}, now())
          on conflict (plaid_account_id) do nothing`;
      }
      return context.json({ linkId: link!.id, institution }, 200);
    } catch (error) {
      return fail(context, error);
    }
  });

  // Which account in the books a bank account feeds. Only bank and card accounts, and one feed per account.
  app.put("/api/bank-feeds/accounts/:accountId", async (context) => {
    const accountId = idParam.safeParse(context.req.param("accountId"));
    const body = zod.object({ ledgerAccountId: zod.string().min(1).nullable() }).safeParse(await context.req.json().catch(() => null));
    if (!accountId.success || !body.success) return context.json({ error: { message: "Invalid request" } }, 400);
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return noCompany(context);
    const sql = getSql();
    const owned = await sql`select a.id from bank_link_accounts a join bank_links l on l.id = a.link_id where a.id = ${accountId.data} and l.ledger_id = ${ledgerId}`;
    if (owned.length === 0) return context.json({ error: { message: "No such linked account for this company" } }, 404);
    const target = body.data.ledgerAccountId;
    if (target) {
      const account = (await getServices(context).accountService.listAccounts()).find((a) => a.id === target);
      if (!account || (account.category !== "BANK" && account.category !== "CREDIT_CARD")) return context.json({ error: { message: "Choose a bank or credit card account" } }, 400);
      const taken = await sql`select a.id from bank_link_accounts a join bank_links l on l.id = a.link_id where l.ledger_id = ${ledgerId} and a.ledger_account_id = ${target} and a.id <> ${accountId.data}`;
      if (taken.length > 0) return context.json({ error: { message: "Another linked account already feeds that account" } }, 409);
    }
    await sql`update bank_link_accounts set ledger_account_id = ${target} where id = ${accountId.data}`;
    return context.json({ ok: true }, 200);
  });

  app.post("/api/bank-feeds/sync", async (context) => {
    const plaid = getPlaidClient();
    if (!plaid.configured || !tokenKey()) return context.json({ error: { message: NOT_CONFIGURED } }, 503);
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return noCompany(context);
    const { links } = await linksFor(ledgerId);
    let added = 0;
    let removed = 0;
    const problems: string[] = [];
    for (const link of links) {
      try {
        const result = await syncLink(link);
        added += result.added;
        removed += result.removed;
      } catch (error) {
        problems.push(`${link.institution_name || "A bank"}: ${error instanceof Error ? error.message : "could not update"}`);
      }
    }
    return context.json({ added, removed, problems }, 200);
  });

  // Lines the app has not taken yet, for accounts that are mapped. Unmapped accounts keep their lines waiting.
  app.get("/api/bank-feeds/lines", async (context) => {
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return context.json([], 200);
    const rows = await getSql()`
      select f.id, f.line_date, f.name, f.merchant, f.amount, a.ledger_account_id
      from bank_feed_lines f join bank_link_accounts a on a.id = f.link_account_id
      where f.ledger_id = ${ledgerId} and not f.delivered and not f.removed and a.ledger_account_id is not null
      order by f.line_date, f.created_at limit 500`;
    return context.json(
      rows.map((r: unknown) => {
        const row = r as { id: string; line_date: Date; name: string; merchant: string | null; amount: string; ledger_account_id: string };
        const amount = Number(row.amount);
        return { id: row.id, accountId: row.ledger_account_id, date: row.line_date.toISOString().slice(0, 10), description: row.name, payee: row.merchant ?? undefined, spent: amount > 0 ? amount : undefined, received: amount < 0 ? -amount : undefined };
      }),
      200
    );
  });

  app.post("/api/bank-feeds/lines/ack", async (context) => {
    const body = zod.object({ ids: zod.array(idParam).min(1).max(500) }).safeParse(await context.req.json().catch(() => null));
    if (!body.success) return context.json({ error: { message: "A list of line ids is required" } }, 400);
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return noCompany(context);
    const done = await getSql()`update bank_feed_lines set delivered = true where ledger_id = ${ledgerId} and id in ${getSql()(body.data.ids)} returning id`;
    return context.json({ acknowledged: done.length }, 200);
  });

  app.delete("/api/bank-feeds/links/:linkId", async (context) => {
    const linkId = idParam.safeParse(context.req.param("linkId"));
    if (!linkId.success) return context.json({ error: { message: "Invalid link id" } }, 400);
    const ledgerId = await ledgerIdFor(context);
    if (!ledgerId) return noCompany(context);
    const sql = getSql();
    const rows = (await sql`select id, ledger_id, access_token_cipher, institution_name, sync_cursor, needs_attention from bank_links where id = ${linkId.data} and ledger_id = ${ledgerId}`) as unknown as LinkRow[];
    if (rows.length === 0) return context.json({ error: { message: "No such link for this company" } }, 404);
    // Tell the bank service first so the connection really ends; if it is unreachable we still remove it here.
    try {
      await getPlaidClient().removeItem(openSecret(rows[0]!.access_token_cipher, tokenKey()));
    } catch {
      // Already gone on their side or unreachable: the local removal below still stops all syncing.
    }
    await sql`delete from bank_links where id = ${linkId.data}`;
    return context.json({ removed: true }, 200);
  });
}
