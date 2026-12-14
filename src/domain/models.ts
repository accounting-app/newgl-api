import { z } from "zod";

export const accountCategorySchema = z.enum([
  "ACCOUNTS_PAYABLE",
  "ACCOUNTS_RECEIVABLE",
  "BANK",
  "CREDIT_CARD",
  "EQUITY",
  "EXPENSE",
  "FIXED_ASSET",
  "INCOME",
  "LONG_TERM_LIABILITY",
  "OTHER_CURRENT_ASSET",
  "OTHER_CURRENT_LIABILITY",
  "OTHER_EXPENSE",
  "OTHER_INCOME"
]);

export const accountStatusSchema = z.enum(["ACTIVE", "ARCHIVED", "CLOSED"]);

export const accountSchema = z.object({
  id: z.string().uuid(),
  code: z.string(),
  name: z.string(),
  category: accountCategorySchema,
  subtype: z.string().optional(),
  currency: z.string().default("USD"),
  openingBalance: z.number().min(0).optional(),
  currentBalance: z.number().default(0),
  allowManualEntries: z.boolean().default(true),
  // Chart of accounts edit mode: a locked account can't be renamed, retyped or deleted until it is unlocked.
  locked: z.boolean().optional(),
  // Position among its siblings (parents among parents, a sub-account among its parent's subs); lower comes first.
  sortOrder: z.number().int().optional(),
  description: z.string().optional(),
  status: accountStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime().optional(),
  archivedAt: z.string().datetime().optional()
});

export const chartAccountTypeSchema = z.enum([
  "ASSET",
  "LIABILITY",
  "EQUITY",
  "REVENUE",
  "EXPENSE"
]);

export const normalBalanceSchema = z.enum(["DEBIT", "CREDIT"]);

export const chartOfAccountSchema = z.object({
  id: z.string().uuid(),
  accountNumber: z.string(),
  name: z.string(),
  description: z.string().optional(),
  accountType: chartAccountTypeSchema,
  accountSubtype: z.string().optional(),
  normalBalance: normalBalanceSchema,
  reportingGroup: z.string().optional(),
  parentAccountId: z.string().uuid().nullable().optional(),
  hierarchyLevel: z.number().int().min(0).optional(),
  isParent: z.boolean().default(false),
  isSystemAccount: z.boolean().default(false),
  allowsManualPostings: z.boolean().default(true),
  currency: z.string().default("USD"),
  openingBalance: z.number().default(0),
  currentBalance: z.number().default(0),
  availableBalance: z.number().default(0),
  status: accountStatusSchema,
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdBy: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime().optional()
});

export const postingEntryTypeSchema = z.enum(["DEBIT", "CREDIT"]);

export const transactionTypeSchema = z.enum([
  "CHECK",
  "DEPOSIT",
  "SALES_RECEIPT",
  "RECEIVE_PAYMENT",
  "BILL_PAYMENT",
  "REFUND",
  "EXPENSE",
  "TRANSFER",
  "JOURNAL_ENTRY",
  // Credits: money owed back. A credit memo lowers what a customer owes, a vendor credit what we owe a vendor,
  // and a credit card credit is a refund on a card. The first two can be applied to invoices / bills.
  "CREDIT_MEMO",
  "VENDOR_CREDIT",
  "CREDIT_CARD_CREDIT"
]);

export const transactionStatusSchema = z.enum([
  "DRAFT",
  "POSTED",
  "VOIDED",
  "DELETED"
]);

export const reconcileStatusSchema = z.enum(["", "C", "R"]);

export const auditLogEntrySchema = z.object({
  action: z.string(),
  userId: z.string(),
  timestamp: z.string(),
  changes: z.record(z.string(), z.unknown()).nullable().optional()
});

export const transactionPostingInputSchema = z.object({
  accountId: z.string().uuid(),
  type: postingEntryTypeSchema,
  amount: z.number().min(0.01),
  /** The form line's Description. */
  description: z.string().optional(),
  /** Other per-line form fields the ledger doesn't interpret (name, qty, rate...). */
  details: z.record(z.string().regex(/^[A-Za-z][\w-]*$/), z.string()).optional()
});

export const transactionSchema = z.object({
  id: z.string().uuid(),
  type: transactionTypeSchema,
  status: transactionStatusSchema,
  transactionDate: z.string(),
  /** Optional due date for A/R (invoice) or A/P (bill) postings -- feeds the aging report. Falls back to transactionDate when unset, matching PlainGL. */
  dueDate: z.string().optional(),
  referenceNumber: z.string().optional(),
  memo: z.string().optional(),
  payee: z.string().optional(),
  accountLabel: z.string().optional(),
  paymentMethod: z.string().optional(),
  /** Other form fields the ledger doesn't interpret (email, mailing address...). */
  details: z.record(z.string().regex(/^[A-Za-z][\w-]*$/), z.string()).optional(),
  sourceAccountId: z.string().uuid().optional(),
  reconcileStatus: reconcileStatusSchema.optional(),
  periodId: z.string().optional(),
  postings: z.array(transactionPostingInputSchema).min(2),
  auditLog: z.array(auditLogEntrySchema).optional(),
  createdBy: z.string().optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
  postedAt: z.string().datetime().optional(),
  voidedAt: z.string().datetime().optional(),
  reversedAt: z.string().datetime().optional(),
  referenceOriginalTransactionId: z.string().uuid().optional()
});

export const ledgerPostingStatusSchema = z.enum([
  "PENDING",
  "POSTED",
  "VOIDED",
  "REVERSED"
]);

export const ledgerPostingSchema = z.object({
  id: z.string().uuid(),
  transactionId: z.string().uuid(),
  registerEntryId: z.string().uuid().optional(),
  accountId: z.string().uuid(),
  accountCode: z.string().optional(),
  accountName: z.string().optional(),
  entryType: postingEntryTypeSchema,
  amount: z.number().min(0.01),
  currency: z.string().default("USD"),
  exchangeRate: z.number().default(1),
  postingDate: z.string(),
  fiscalPeriod: z.string(),
  memo: z.string().optional(),
  referenceNumber: z.string().optional(),
  sourceDocumentType: transactionTypeSchema.optional(),
  sourceDocumentId: z.string().uuid().optional(),
  reconciliationStatus: z.enum(["UNRECONCILED", "RECONCILED"]).default("UNRECONCILED"),
  status: ledgerPostingStatusSchema,
  createdBy: z.string().optional(),
  createdAt: z.string().datetime(),
  postedAt: z.string().datetime().optional(),
  voidedAt: z.string().datetime().optional(),
  reversedAt: z.string().datetime().optional()
});

export const registerEntrySchema = z.object({
  id: z.string().uuid(),
  accountId: z.string().uuid(),
  transactionId: z.string().uuid(),
  transactionType: transactionTypeSchema,
  refNumber: z.string().optional(),
  payee: z.string().optional(),
  accountLabel: z.string().optional(),
  memo: z.string().optional(),
  payment: z.number().min(0).optional(),
  deposit: z.number().min(0).optional(),
  reconcileStatus: reconcileStatusSchema.default(""),
  runningBalance: z.number(),
  postedAt: z.string().datetime().optional(),
  date: z.string(),
  status: transactionStatusSchema,
  createdBy: z.string().optional(),
  createdAt: z.string().datetime()
});

export type Account = z.infer<typeof accountSchema>;
export type ReorderAccountsInput = z.infer<typeof reorderAccountsInputSchema>;
export type ChartOfAccount = z.infer<typeof chartOfAccountSchema>;
export type PostingEntryType = z.infer<typeof postingEntryTypeSchema>;
export type TransactionType = z.infer<typeof transactionTypeSchema>;
export type TransactionStatus = z.infer<typeof transactionStatusSchema>;
export type ReconcileStatus = z.infer<typeof reconcileStatusSchema>;
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;
export type TransactionPostingInput = z.infer<typeof transactionPostingInputSchema>;
export type Transaction = z.infer<typeof transactionSchema>;
export type LedgerPosting = z.infer<typeof ledgerPostingSchema>;
export type RegisterEntry = z.infer<typeof registerEntrySchema>;

export type AccountHierarchy = Array<
  ChartOfAccount & {
    children: ChartOfAccount[];
  }
>;

export type UpdateTransactionInput = z.infer<typeof updateTransactionInputSchema>;

export type CreateAccountInput = Pick<
  Account,
  "code" | "name" | "category" | "currency" | "openingBalance"
> & { subtype?: string };

export type UpdateAccountInput = Partial<
  Pick<Account, "code" | "name" | "status" | "subtype" | "allowManualEntries" | "locked" | "sortOrder" | "description" | "category">
> & { updateSubaccountNumbers?: boolean };

export type CreateTransactionInput = Pick<
  Transaction,
  | "type"
  | "transactionDate"
  | "dueDate"
  | "referenceNumber"
  | "memo"
  | "paymentMethod"
  | "details"
  | "payee"
  | "accountLabel"
  | "sourceAccountId"
  | "reconcileStatus"
  | "postings"
>;

export type LedgerStore = {
  accounts: Account[];
  chartAccounts: ChartOfAccount[];
  transactions: Transaction[];
  ledgerPostings: LedgerPosting[];
  registerEntries: RegisterEntry[];
};

export const createAccountInputSchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  category: accountCategorySchema,
  subtype: z.string().optional(),
  currency: z.string().default("USD"),
  openingBalance: z.number().min(0).optional()
});

export const updateAccountInputSchema = z.object({
  name: z.string().min(1).optional(),
  // The account number. With updateSubaccountNumbers, the sub-accounts are numbered on from it.
  code: z.string().trim().min(1).max(20).optional(),
  updateSubaccountNumbers: z.boolean().optional(),
  // Only within a family that keeps the same normal balance (see account-service); a parent's sub-accounts follow it.
  category: accountCategorySchema.optional(),
  status: accountStatusSchema.optional(),
  subtype: z.string().optional(),
  allowManualEntries: z.boolean().optional(),
  locked: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
  description: z.string().optional()
});

// Edit mode drag and drop: new positions, and new names when a sub-account moves under another parent, applied together or not at all.
export const reorderAccountsInputSchema = z.object({
  moves: z
    .array(z.object({ id: z.string().uuid(), name: z.string().min(1).optional(), sortOrder: z.number().int() }))
    .min(1)
    .max(500)
});

export const cleanupJobSchema = z.enum(["Edit mode", "Cleanup session"]);

export const cleanupEntrySchema = z.object({
  id: z.string().uuid(),
  at: z.string().datetime(),
  job: cleanupJobSchema,
  approvedBy: z.string(),
  description: z.string()
});

export const createCleanupEntryInputSchema = z.object({
  job: cleanupJobSchema,
  description: z.string().min(1).max(500)
});

export const createTransactionInputSchema = z.object({
  type: transactionTypeSchema,
  transactionDate: z.string(),
  dueDate: z.string().optional(),
  referenceNumber: z.string().optional(),
  memo: z.string().optional(),
  payee: z.string().optional(),
  accountLabel: z.string().optional(),
  paymentMethod: z.string().optional(),
  details: z.record(z.string().regex(/^[A-Za-z][\w-]*$/), z.string()).optional(),
  sourceAccountId: z.string().uuid().optional(),
  reconcileStatus: reconcileStatusSchema.optional(),
  postings: z.array(transactionPostingInputSchema).min(2)
});

/**
 * Re-saving a transaction from its full form: every field and line is replaced.
 * Type, status and reconcile mark are not editable here.
 */
export const updateTransactionInputSchema = createTransactionInputSchema.omit({ type: true, reconcileStatus: true });

export const importTransactionCategorySplitSchema = z.object({
  accountId: z.string().uuid(),
  amount: z.number().positive()
});

export const importTransactionRowInputSchema = z
  .object({
    clientRowId: z.string(),
    transactionDate: z.string(),
    payee: z.string().optional(),
    memo: z.string().optional(),
    amount: z.number(),
    /** Single-category rows set this; multi-category rows set categorySplits instead -- exactly one of the two must be present. */
    categoryAccountId: z.string().uuid().optional(),
    categorySplits: z.array(importTransactionCategorySplitSchema).min(2).optional(),
    referenceNumber: z.string().optional()
  })
  .refine((row) => (row.categoryAccountId ? !row.categorySplits : !!row.categorySplits), {
    message: "A row must set exactly one of categoryAccountId or categorySplits."
  });

export const importTransactionsInputSchema = z.object({
  mainAccountId: z.string().uuid(),
  rows: z.array(importTransactionRowInputSchema).min(1).max(500)
});

export const importTransactionRowResultSchema = z.object({
  clientRowId: z.string(),
  status: z.enum(["CREATED", "FAILED"]),
  transactionId: z.string().uuid().optional(),
  error: z.string().optional()
});

export const importTransactionsResultSchema = z.object({
  succeeded: z.number(),
  failed: z.number(),
  results: z.array(importTransactionRowResultSchema)
});

export type ImportTransactionCategorySplit = z.infer<typeof importTransactionCategorySplitSchema>;
export type ImportTransactionRowInput = z.infer<typeof importTransactionRowInputSchema>;
export type ImportTransactionsInput = z.infer<typeof importTransactionsInputSchema>;
export type ImportTransactionRowResult = z.infer<typeof importTransactionRowResultSchema>;
export type ImportTransactionsResult = z.infer<typeof importTransactionsResultSchema>;

export const updateRegisterEntryInputSchema = z.object({
  date: z.string(),
  refNumber: z.string().optional(),
  payee: z.string().optional(),
  memo: z.string().optional(),
  payment: z.number().min(0).optional(),
  deposit: z.number().min(0).optional(),
  reconcileStatus: reconcileStatusSchema.optional(),
  counterpartyAccountId: z.string().uuid().optional()
});

// Batch edit from the register (RightTool-style "Batch -> Edit"): each item is
// a full single-entry update, so the caller decides every field's final value
// (including "append to memo", "change year only", "sequential ref no."),
// and the server applies them all-or-nothing. Amounts are deliberately not
// part of a batch -- those are edited one transaction at a time.
export const batchUpdateRegisterEntriesInputSchema = z.object({
  updates: z
    .array(
      z.object({
        entryId: z.string().uuid(),
        date: z.string(),
        refNumber: z.string().optional(),
        payee: z.string().optional(),
        memo: z.string().optional(),
        reconcileStatus: reconcileStatusSchema.optional(),
        counterpartyAccountId: z.string().uuid().optional(),
        /** An empty string clears it; leaving it out keeps what is there. */
        className: z.string().max(200).optional(),
        location: z.string().max(200).optional()
      })
    )
    .min(1)
    .max(500)
});

export const batchDeleteRegisterEntriesInputSchema = z.object({
  entryIds: z.array(z.string().uuid()).min(1).max(500)
});

export const setReconcileStatusInputSchema = z.object({
  status: reconcileStatusSchema
});

export const errorResponseSchema = z.object({
  error: z.string()
});

// Deterministic bank rules (PLAINGL_FEATURES_TO_IMPLEMENT.md #7) -- see
// supabase/migrations/20260812120000_create_bank_rules.sql for schema notes.
// "rawMemo" matches the bank's original, unprocessed description text before
// any cleanup/aliasing -- distinct from "memo", which is whatever the CSV
// import mapped into the row's user-facing memo (PlainGL parity: PlainGL
// rules can match either independently). Only CSV-imported rows carry a raw
// value distinct from memo; other paths (manual entries) have no separate
// raw source text, so callers fall back to memo there.
export const bankRuleFieldSchema = z.enum(["payee", "memo", "rawMemo", "amount"]);

export const bankRuleTextOperatorSchema = z.enum(["contains", "not_contains", "equals", "starts_with", "regex"]);
export const bankRuleAmountOperatorSchema = z.enum(["greater_than", "less_than", "between"]);
export const bankRuleOperatorSchema = z.union([bankRuleTextOperatorSchema, bankRuleAmountOperatorSchema]);

export const bankRuleConditionSchema = z.object({
  field: bankRuleFieldSchema,
  operator: bankRuleOperatorSchema,
  value: z.string().min(1),
  // Only meaningful when operator is "between".
  valueTo: z.string().min(1).optional()
});

export const bankRuleDirectionSchema = z.enum(["ANY", "INFLOW", "OUTFLOW"]);

export const bankRuleSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  targetAccountId: z.string().min(1),
  conditions: z.array(bankRuleConditionSchema).min(1),
  enabled: z.boolean(),
  priority: z.number().int(),
  /** Posts matched rows immediately, bypassing manual review -- see the CSV import wizard's "Auto-post N" action. */
  autoPost: z.boolean(),
  /** Restricts which side of a transaction this rule can match: money in, money out, or either. */
  direction: bankRuleDirectionSchema,
  /** When set, this rule only applies to imports into this specific account. Undefined/null = applies to every account. */
  scopedAccountId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const createBankRuleInputSchema = z.object({
  name: z.string().min(1),
  targetAccountId: z.string().min(1),
  conditions: z.array(bankRuleConditionSchema).min(1),
  enabled: z.boolean().optional(),
  priority: z.number().int().optional(),
  autoPost: z.boolean().optional(),
  direction: bankRuleDirectionSchema.optional(),
  scopedAccountId: z.string().optional()
});

export const updateBankRuleInputSchema = z.object({
  name: z.string().min(1).optional(),
  targetAccountId: z.string().min(1).optional(),
  conditions: z.array(bankRuleConditionSchema).min(1).optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().optional(),
  autoPost: z.boolean().optional(),
  direction: bankRuleDirectionSchema.optional(),
  scopedAccountId: z.string().nullable().optional()
});

export type BankRuleField = z.infer<typeof bankRuleFieldSchema>;
export type BankRuleOperator = z.infer<typeof bankRuleOperatorSchema>;
export type BankRuleCondition = z.infer<typeof bankRuleConditionSchema>;
export type BankRule = z.infer<typeof bankRuleSchema>;
export type CreateBankRuleInput = z.infer<typeof createBankRuleInputSchema>;
export type UpdateBankRuleInput = z.infer<typeof updateBankRuleInputSchema>;

// Bank feed exclude memory (PLAINGL_FEATURES_TO_IMPLEMENT.md #11) -- see
// supabase/migrations/20260813120000_create_excluded_feed_rows.sql for schema notes.
export const excludedFeedRowSchema = z.object({
  id: z.string().uuid(),
  mainAccountId: z.string().min(1),
  payee: z.string().min(1),
  amount: z.number(),
  createdAt: z.string()
});

export const createExcludedFeedRowInputSchema = z.object({
  mainAccountId: z.string().min(1),
  payee: z.string().min(1),
  amount: z.number()
});

export type ExcludedFeedRow = z.infer<typeof excludedFeedRowSchema>;
export type CreateExcludedFeedRowInput = z.infer<typeof createExcludedFeedRowInputSchema>;
