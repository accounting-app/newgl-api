import type { AccountService } from "@/application/contracts";
import type { LedgerRepository } from "@/application/contracts";
import { ConflictError, NotFoundError } from "@/core/errors";
import { buildChartAccount, rebuildDerivedViews, updateAccountBalances } from "@/core/ledger-engine";
import { DEBIT_NORMAL_CATEGORIES } from "@/core/accounting-reports";
import { getPeriodIdForDate } from "@/core/periods";
import type {
  Account,
  AccountHierarchy,
  CreateAccountInput,
  LedgerStore,
  Transaction,
  TransactionPostingInput,
  ReorderAccountsInput,
  UpdateAccountInput
} from "@/domain/models";
import { accountPathFromName } from "@/infra/beancount/account-paths";
import { createId } from "@/shared/utils/id";
import { nowIso, todayIsoDate } from "@/shared/utils/date";

const OPENING_BALANCE_EQUITY_NAME = "Opening Balance Equity";
const OPENING_BALANCE_EQUITY_CODE = "9000";

function requireAccount(accounts: Account[], id: string): Account {
  const account = accounts.find((item) => item.id === id);
  if (!account) {
    throw new NotFoundError(`Account ${id} not found`);
  }
  return account;
}

/** A locked account keeps its name and detail type until it is unlocked (in the same call or an earlier one). */
function assertEditable(account: Account, input: UpdateAccountInput): void {
  if (!account.locked || input.locked === false) return;
  const renames = input.name !== undefined && input.name !== account.name;
  const retypes = input.subtype !== undefined && input.subtype !== account.subtype;
  if (renames || retypes) {
    throw new ConflictError(`"${account.name}" is locked. Unlock it before changing its name or detail type.`);
  }
}

// QuickBooks only lets an account change type inside its own family; every family keeps the same normal balance,
// so balances and reports do not change. Receivable, payable and equity accounts stay as they are.
const TYPE_FAMILIES: Account["category"][][] = [
  ["BANK", "OTHER_CURRENT_ASSET", "FIXED_ASSET"],
  ["CREDIT_CARD", "OTHER_CURRENT_LIABILITY", "LONG_TERM_LIABILITY"],
  ["INCOME", "OTHER_INCOME"],
  ["EXPENSE", "OTHER_EXPENSE"]
];

export function canChangeCategory(from: Account["category"], to: Account["category"]): boolean {
  return TYPE_FAMILIES.some((family) => family.includes(from) && family.includes(to));
}

/** Sub-accounts are named "Parent:Child", so the ones under `name` are found by that prefix. */
function subAccountsOf(accounts: Account[], account: Account): Account[] {
  return accounts.filter((other) => other.id !== account.id && other.name.startsWith(`${account.name}:`));
}

/**
 * Gives an account a new number. With `withSubaccounts`, the accounts under it are numbered on from it in their
 * present order (6000 -> 6001, 6002; "A" -> "A-1"), skipping numbers other accounts use; locked ones keep theirs.
 */
function renumberAccount(store: LedgerStore, account: Account, code: string, withSubaccounts: boolean): void {
  const moving = withSubaccounts
    ? subAccountsOf(store.accounts, account)
        .filter((child) => !child.locked)
        .sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity) || a.code.localeCompare(b.code, "en", { numeric: true }))
    : [];
  const changing = new Set([account.id, ...moving.map((child) => child.id)]);
  if (code !== account.code) {
    const holder = store.accounts.find((other) => !changing.has(other.id) && other.code === code);
    if (holder) throw new ConflictError(`Account number "${code}" is already used by "${holder.name}".`);
  }
  const taken = new Set(store.accounts.filter((other) => !changing.has(other.id)).map((other) => other.code));
  taken.add(code);
  const numeric = /^\d+$/.test(code) ? Number(code) : null;
  let step = 0;
  const next = () => {
    let candidate: string;
    do candidate = numeric === null ? `${code}-${++step}` : String(numeric + ++step).padStart(code.length, "0");
    while (taken.has(candidate));
    taken.add(candidate);
    return candidate;
  };
  const at = nowIso();
  for (const [target, number] of [[account, code] as const, ...moving.map((child) => [child, next()] as const)]) {
    target.code = number;
    target.updatedAt = at;
    const chart = store.chartAccounts.find((item) => item.id === target.id);
    if (chart) Object.assign(chart, { accountNumber: number, updatedAt: at });
  }
}

function findOrCreateOpeningBalanceEquityAccount(store: LedgerStore, createdAt: string): Account {
  const existing = store.accounts.find(
    (account) => account.category === "EQUITY" && account.name === OPENING_BALANCE_EQUITY_NAME
  );
  if (existing) {
    return existing;
  }

  let code = OPENING_BALANCE_EQUITY_CODE;
  let suffix = 1;
  while (store.accounts.some((account) => account.code === code)) {
    code = `${OPENING_BALANCE_EQUITY_CODE}-${suffix++}`;
  }

  const account: Account = {
    id: createId(),
    code,
    name: OPENING_BALANCE_EQUITY_NAME,
    category: "EQUITY",
    currency: "USD",
    openingBalance: 0,
    currentBalance: 0,
    allowManualEntries: true,
    locked: false,
    status: "ACTIVE",
    createdAt
  };
  store.accounts.push(account);
  store.chartAccounts.push(buildChartAccount(account, createdAt));
  return account;
}

function auditEntry(action: string, timestamp: string) {
  return { action, userId: "user", timestamp, changes: null };
}

/**
 * Posts a balanced JOURNAL_ENTRY against a system "Opening Balance Equity"
 * account so a new account's opening balance is real double-entry, not just
 * a number on the account row (which would leave the trial balance out of
 * balance -- see PLAINGL_FEATURES_TO_IMPLEMENT.md #15).
 */
function postOpeningBalance(store: LedgerStore, account: Account, amount: number, createdAt: string): void {
  const equityAccount = findOrCreateOpeningBalanceEquityAccount(store, createdAt);
  const isDebitNormal = DEBIT_NORMAL_CATEGORIES.has(account.category);
  const postings: TransactionPostingInput[] = isDebitNormal
    ? [
        { accountId: account.id, type: "DEBIT", amount },
        { accountId: equityAccount.id, type: "CREDIT", amount }
      ]
    : [
        { accountId: account.id, type: "CREDIT", amount },
        { accountId: equityAccount.id, type: "DEBIT", amount }
      ];

  const transactionDate = todayIsoDate();
  const transaction: Transaction = {
    id: createId(),
    type: "JOURNAL_ENTRY",
    status: "POSTED",
    transactionDate,
    memo: "Opening balance",
    periodId: getPeriodIdForDate(transactionDate),
    postings,
    auditLog: [auditEntry("created", createdAt), auditEntry("posted", createdAt)],
    createdAt,
    updatedAt: createdAt,
    postedAt: createdAt,
    createdBy: "user"
  };
  store.transactions.push(transaction);
  rebuildDerivedViews(store);
  updateAccountBalances(store, [account.id, equityAccount.id]);
}

export class AccountServiceImpl implements AccountService {
  constructor(private readonly repository: LedgerRepository) {}

  async createAccount(input: CreateAccountInput): Promise<Account> {
    return this.repository.mutate(async (store) => {
      const exists = store.accounts.find((account) => account.code === input.code);
      if (exists) {
        throw new ConflictError(`Account code "${input.code}" is already in use.`);
      }
      const createdAt = nowIso();
      const account: Account = {
        id: createId(),
        code: input.code,
        name: input.name,
        category: input.category,
        subtype: input.subtype,
        currency: input.currency ?? "USD",
        openingBalance: 0,
        currentBalance: 0,
        allowManualEntries: true,
        locked: false,
        status: "ACTIVE",
        createdAt
      };
      store.accounts.push(account);
      store.chartAccounts.push(buildChartAccount(account, createdAt));
      accountPathFromName(account.category, account.name);

      const openingBalance = input.openingBalance ?? 0;
      if (openingBalance > 0) {
        postOpeningBalance(store, account, openingBalance, createdAt);
      }

      return account;
    });
  }

  async updateAccount(id: string, input: UpdateAccountInput): Promise<Account> {
    return this.repository.mutate(async (store) => {
      const account = requireAccount(store.accounts, id);
      assertEditable(account, input);
      const { category, code, updateSubaccountNumbers, ...rest } = input;
      const renumbered = code !== undefined && (code !== account.code || updateSubaccountNumbers === true);
      if (renumbered && account.locked && input.locked !== false) {
        throw new ConflictError(`"${account.name}" is locked. Unlock it before changing its number.`);
      }
      const retyped = category !== undefined && category !== account.category;
      if (retyped) {
        if (account.locked && input.locked !== false) {
          throw new ConflictError(`"${account.name}" is locked. Unlock it before changing its type.`);
        }
        if (account.name.includes(":")) {
          throw new ConflictError(`"${account.name}" is a sub-account. Change the type of its parent account instead.`);
        }
        if (!canChangeCategory(account.category, category)) {
          throw new ConflictError(`An account of this type can't become ${category}. Accounts only change type inside their own group (for example Bank, Other current assets and Fixed assets).`);
        }
        const children = subAccountsOf(store.accounts, account);
        const stuck = children.find((child) => !canChangeCategory(child.category, category));
        if (stuck) throw new ConflictError(`Its sub-account "${stuck.name}" can't become ${category}.`);
        const at = nowIso();
        for (const child of [account, ...children]) {
          child.category = category;
          child.updatedAt = at;
          const childChart = store.chartAccounts.find((item) => item.id === child.id);
          if (childChart) Object.assign(childChart, buildChartAccount(child, childChart.createdAt), { updatedAt: at });
        }
      }
      // Numbered before a rename in the same call, which is what finds the sub-accounts by the current name.
      if (renumbered) renumberAccount(store, account, code, updateSubaccountNumbers === true);
      Object.assign(account, rest, { updatedAt: nowIso() });
      const chart = store.chartAccounts.find((item) => item.id === id);
      if (chart) {
        Object.assign(chart, {
          name: account.name,
          status: account.status,
          accountSubtype: account.subtype,
          allowsManualPostings: account.allowManualEntries,
          updatedAt: account.updatedAt
        });
      }
      return account;
    });
  }

  async reorderAccounts(input: ReorderAccountsInput): Promise<Account[]> {
    return this.repository.mutate(async (store) => {
      // Check everything first so a refused move leaves the chart exactly as it was.
      const ids = new Set<string>();
      const newNames = new Map<string, string>();
      for (const move of input.moves) {
        if (ids.has(move.id)) throw new ConflictError("The same account appears twice in this move.");
        ids.add(move.id);
        const account = requireAccount(store.accounts, move.id);
        if (move.name !== undefined && move.name !== account.name) {
          assertEditable(account, { name: move.name });
          newNames.set(account.id, move.name);
        }
      }
      const seen = new Set<string>();
      for (const account of store.accounts) {
        if (account.status === "ARCHIVED") continue;
        const key = `${account.category}|${(newNames.get(account.id) ?? account.name).toLowerCase()}`;
        if (seen.has(key)) throw new ConflictError(`There is already an account named "${newNames.get(account.id) ?? account.name}".`);
        seen.add(key);
      }
      const updatedAt = nowIso();
      return input.moves.map((move) => {
        const account = requireAccount(store.accounts, move.id);
        account.name = newNames.get(account.id) ?? account.name;
        account.sortOrder = move.sortOrder;
        account.updatedAt = updatedAt;
        const chart = store.chartAccounts.find((item) => item.id === account.id);
        if (chart) Object.assign(chart, { name: account.name, updatedAt });
        return account;
      });
    });
  }

  async closeAccount(id: string): Promise<void> {
    await this.repository.mutate(async (store) => {
      const account = requireAccount(store.accounts, id);
      account.status = "CLOSED";
      account.updatedAt = nowIso();
      const chart = store.chartAccounts.find((item) => item.id === id);
      if (chart) {
        chart.status = "CLOSED";
        chart.updatedAt = account.updatedAt;
      }
    });
  }

  async deleteAccount(id: string): Promise<void> {
    await this.repository.mutate(async (store) => {
      const account = requireAccount(store.accounts, id);
      if (account.locked) {
        throw new ConflictError(`"${account.name}" is locked. Unlock it before deleting it.`);
      }
      const hasActivity = store.transactions.some((transaction) =>
        transaction.postings.some((posting) => posting.accountId === id)
      );
      if (hasActivity) {
        throw new ConflictError(`"${account.name}" has transaction activity and can't be deleted -- archive it instead.`);
      }
      store.accounts = store.accounts.filter((item) => item.id !== id);
      store.chartAccounts = store.chartAccounts.filter((item) => item.id !== id);
    });
  }

  async getAccountById(id: string): Promise<Account> {
    return requireAccount(this.repository.getStore().accounts, id);
  }

  async listAccounts(): Promise<Account[]> {
    return [...this.repository.getStore().accounts];
  }

  async getAccountHierarchy(): Promise<AccountHierarchy> {
    const store = this.repository.getStore();
    return store.chartAccounts.map((account) => ({
      ...account,
      children: store.chartAccounts.filter((candidate) => candidate.parentAccountId === account.id)
    }));
  }
}
