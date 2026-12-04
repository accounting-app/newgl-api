import type { AccountService, TransactionService } from "@/application/contracts";

export type ContactKind = "CUSTOMER" | "VENDOR";

const OPENING_BALANCE_EQUITY = { name: "Opening Balance Equity", code: "9000" };
const CONTROL_ACCOUNT = {
  // A customer starts out owing us (Accounts Receivable, debit); we start out owing a vendor (Accounts Payable, credit).
  CUSTOMER: { category: "ACCOUNTS_RECEIVABLE", name: "Accounts Receivable", code: "1010" },
  VENDOR: { category: "ACCOUNTS_PAYABLE", name: "Accounts Payable", code: "2000" }
} as const;

async function findOrCreate(accountService: AccountService, category: "ACCOUNTS_RECEIVABLE" | "ACCOUNTS_PAYABLE" | "EQUITY", name: string, code: string): Promise<string> {
  const accounts = await accountService.listAccounts();
  // The receivable and payable accounts are unique by category; equity has many accounts, so match the name too.
  const existing = accounts.find((account) => account.category === category && (category !== "EQUITY" || account.name === name));
  if (existing) return existing.id;
  let nextCode = code;
  let suffix = 1;
  while (accounts.some((account) => account.code === nextCode)) nextCode = `${code}-${suffix++}`;
  return (await accountService.createAccount({ code: nextCode, name, category, currency: "USD" })).id;
}

/**
 * Keeps a contact's opening balance on the books, like QuickBooks: a customer's posts Dr Accounts Receivable /
 * Cr Opening Balance Equity, a vendor's Cr Accounts Payable / Dr Opening Balance Equity, both filed under the
 * contact's name so their balance picks it up. A previous entry is voided first, so changing or clearing the
 * balance never leaves the old one behind. Returns the new entry's id, or null when there is no balance.
 */
export async function postContactOpeningBalance(input: {
  accountService: AccountService;
  transactionService: TransactionService;
  kind: ContactKind;
  name: string;
  amount: number | null;
  asOf: string | null;
  previousTransactionId: string | null;
}): Promise<string | null> {
  const { accountService, transactionService, kind, name, amount, asOf, previousTransactionId } = input;
  if (previousTransactionId) {
    try {
      await transactionService.voidTransaction(previousTransactionId);
    } catch {
      // Already voided or removed from the ledger: nothing left to reverse.
    }
  }
  if (amount === null || amount <= 0) return null;

  const control = CONTROL_ACCOUNT[kind];
  const controlId = await findOrCreate(accountService, control.category, control.name, control.code);
  const equityId = await findOrCreate(accountService, "EQUITY", OPENING_BALANCE_EQUITY.name, OPENING_BALANCE_EQUITY.code);
  const draft = await transactionService.createTransaction({
    type: "JOURNAL_ENTRY",
    transactionDate: asOf ?? new Date().toISOString().slice(0, 10),
    memo: "Opening balance",
    payee: name,
    postings:
      kind === "CUSTOMER"
        ? [
            { accountId: controlId, type: "DEBIT", amount },
            { accountId: equityId, type: "CREDIT", amount }
          ]
        : [
            { accountId: controlId, type: "CREDIT", amount },
            { accountId: equityId, type: "DEBIT", amount }
          ]
  });
  return (await transactionService.postTransaction(draft.id)).id;
}
