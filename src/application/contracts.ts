import type {
  Account,
  AccountHierarchy,
  CreateAccountInput,
  CreateTransactionInput,
  ImportTransactionsInput,
  ImportTransactionsResult,
  LedgerPosting,
  ReconcileStatus,
  RegisterEntry,
  Transaction,
  TransactionStatus,
  ReorderAccountsInput,
  UpdateAccountInput
} from "@/domain/models";

export interface AccountService {
  createAccount(input: CreateAccountInput): Promise<Account>;
  updateAccount(id: string, input: UpdateAccountInput): Promise<Account>;
  /** Applies drag-and-drop moves (new positions and names) all at once, or none of them. */
  reorderAccounts(input: ReorderAccountsInput): Promise<Account[]>;
  closeAccount(id: string): Promise<void>;
  /** Permanently removes an account with zero posting activity. Throws if any transaction posts to it -- use closeAccount (Archive) instead for accounts with history. */
  deleteAccount(id: string): Promise<void>;
  getAccountById(id: string): Promise<Account>;
  listAccounts(): Promise<Account[]>;
  getAccountHierarchy(): Promise<AccountHierarchy>;
}

export type ListTransactionsFilter = {
  status?: TransactionStatus;
  sourceAccountId?: string;
};

export interface TransactionService {
  createTransaction(input: CreateTransactionInput): Promise<Transaction>;
  getTransactionById(id: string): Promise<Transaction>;
  updateTransaction(id: string, input: import("@/domain/models").UpdateTransactionInput): Promise<Transaction>;
  listTransactions(filter?: ListTransactionsFilter): Promise<Transaction[]>;
  /**
   * Gives every transaction filed under the payee name `from` (ignoring case and surrounding spaces) the
   * name `to`, in one step. Only the name changes -- no amounts, dates or accounts -- so it works on
   * reconciled transactions and in closed periods. When `onlyTypes` is given, only transactions of those
   * types change. Returns how many transactions changed.
   */
  renamePayee(from: string, to: string, onlyTypes?: readonly import("@/domain/models").TransactionType[]): Promise<number>;
  postTransaction(id: string): Promise<Transaction>;
  voidTransaction(id: string, label?: string): Promise<Transaction>;
  reverseTransaction(id: string): Promise<Transaction>;
  createDeposit(input: Omit<CreateTransactionInput, "type">): Promise<Transaction>;
  createTransfer(input: Omit<CreateTransactionInput, "type">): Promise<Transaction>;
  importTransactions(input: ImportTransactionsInput): Promise<ImportTransactionsResult>;
}

export interface LedgerService {
  getPostingsByTransactionId(transactionId: string): Promise<LedgerPosting[]>;
  listPostings(): Promise<LedgerPosting[]>;
}

export interface RegisterService {
  listRegisterEntries(accountId: string): Promise<RegisterEntry[]>;
  getTransactionDetail(transactionId: string): Promise<{
    transaction: Transaction;
    postings: LedgerPosting[];
    registerEntries: RegisterEntry[];
  }>;
  updateRegisterEntry(
    entryId: string,
    input: Pick<RegisterEntry, "date" | "refNumber" | "payee" | "memo"> & {
      payment?: number;
      deposit?: number;
      reconcileStatus?: ReconcileStatus;
      counterpartyAccountId?: string;
    }
  ): Promise<RegisterEntry>;
  /** Several updates in one ledger mutation: all apply or none do (see RegisterServiceImpl). */
  batchUpdateRegisterEntries(
    updates: Array<
      Pick<RegisterEntry, "date" | "refNumber" | "payee" | "memo"> & {
        entryId: string;
        reconcileStatus?: ReconcileStatus;
        counterpartyAccountId?: string;
      }
    >
  ): Promise<RegisterEntry[]>;
  setReconcileStatus(entryId: string, status: ReconcileStatus): Promise<RegisterEntry>;
  deleteRegisterEntry(entryId: string): Promise<RegisterEntry>;
  /** Deletes several entries' transactions in one ledger mutation: all or nothing. */
  batchDeleteRegisterEntries(entryIds: string[]): Promise<RegisterEntry[]>;
}

export interface LedgerRepository {
  load(): Promise<void>;
  getStore(): import("@/domain/models").LedgerStore;
  mutate<T>(fn: (store: import("@/domain/models").LedgerStore) => Promise<T>): Promise<T>;
}
