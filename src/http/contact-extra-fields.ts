import { z as zod } from "@hono/zod-openapi";

import type { ServiceContainer } from "@/application/service-container";
import { postContactOpeningBalance, type ContactKind } from "@/http/contact-opening-balance";
import { getSql } from "@/infra/postgres/client";

// What customers and vendors share beyond their own text fields: an opening balance (posted to the ledger)
// and values for the company's custom fields.

const isoDate = zod.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a yyyy-mm-dd date.");

export const extraWritableFields = {
  /** What the contact owed (a customer) or was owed (a vendor) when the books start. null or 0 clears it. */
  openingBalance: zod.number().min(0).max(1_000_000_000_000).nullable().optional(),
  /** The "as of" date of the opening balance. */
  openingBalanceDate: isoDate.nullable().optional(),
  /** Custom field values by field id; an empty string removes a value. Ids not sent are left as they are. */
  customValues: zod.record(zod.string().uuid(), zod.string().trim().max(200)).optional()
};

export const extraOutputFields = {
  openingBalance: zod.number().optional(),
  openingBalanceDate: zod.string().optional(),
  customValues: zod.record(zod.string(), zod.string())
};

export type ExtraRow = {
  opening_balance: string | number | null;
  opening_balance_date: Date | string | null;
  opening_balance_transaction_id: string | null;
  custom_values: Record<string, string> | null;
};

export const EXTRA_COLUMNS = ["opening_balance", "opening_balance_date", "opening_balance_transaction_id", "custom_values"];

const dateText = (value: Date | string | null): string | null => (value === null ? null : typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10));

export function serializeExtras(row: ExtraRow) {
  const amount = row.opening_balance === null ? undefined : Number(row.opening_balance);
  return {
    openingBalance: amount,
    openingBalanceDate: dateText(row.opening_balance_date) ?? undefined,
    customValues: row.custom_values ?? {}
  };
}

/** Every custom value must belong to a field of this company and contact kind; returns a message, or null when fine. */
export async function checkCustomValues(ledgerId: string, kind: ContactKind, values: Record<string, string> | undefined): Promise<string | null> {
  const ids = Object.keys(values ?? {});
  if (ids.length === 0) return null;
  const rows = await getSql()`select id from custom_fields where ledger_id = ${ledgerId} and kind = ${kind} and id in ${getSql()(ids)}`;
  return rows.length === ids.length ? null : "One of the custom fields doesn't exist for this company.";
}

/** The stored values with a patch applied: new values replace, an empty string removes. */
export function mergeCustomValues(current: Record<string, string> | null, patch: Record<string, string>): Record<string, string> {
  const next = { ...(current ?? {}) };
  for (const [id, value] of Object.entries(patch)) {
    if (value === "") delete next[id];
    else next[id] = value;
  }
  return next;
}

/**
 * Puts a changed opening balance on the books (see postContactOpeningBalance) and remembers the entry on the
 * contact. Does nothing when neither the amount nor the date changed.
 */
export async function syncOpeningBalance(input: {
  table: "customers" | "vendors";
  kind: ContactKind;
  id: string;
  name: string;
  services: Pick<ServiceContainer, "accountService" | "transactionService">;
  current: ExtraRow | null;
  amount: number | null | undefined;
  date: string | null | undefined;
}): Promise<void> {
  const currentAmount = input.current?.opening_balance == null ? null : Number(input.current.opening_balance);
  const currentDate = input.current ? dateText(input.current.opening_balance_date) : null;
  const amount = input.amount !== undefined ? (input.amount === 0 ? null : input.amount) : currentAmount;
  const date = input.date !== undefined ? input.date : currentDate;
  if (amount === currentAmount && date === currentDate) return;

  const transactionId = await postContactOpeningBalance({
    accountService: input.services.accountService,
    transactionService: input.services.transactionService,
    kind: input.kind,
    name: input.name,
    amount,
    asOf: date,
    previousTransactionId: input.current?.opening_balance_transaction_id ?? null
  });
  await getSql().unsafe(`update ${input.table} set opening_balance = $1, opening_balance_date = $2, opening_balance_transaction_id = $3, updated_at = now() where id = $4`, [amount, date, transactionId, input.id]);
}
