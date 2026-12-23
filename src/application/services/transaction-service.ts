import type { LedgerRepository, ListTransactionsFilter, TransactionService } from "@/application/contracts";
import { NotFoundError, ValidationError } from "@/core/errors";
import { validateDoubleEntry } from "@/core/accounting-reports";
import { getPeriodIdForDate, validateTransactionPeriod } from "@/core/periods";
import {
  rebuildDerivedViews,
  requireAccount,
  updateAccountBalances
} from "@/core/ledger-engine";
import type {
  CreateTransactionInput,
  ImportTransactionRowResult,
  ImportTransactionsInput,
  ImportTransactionsResult,
  Transaction,
  TransactionPostingInput,
  TransactionType,
  UpdateTransactionInput
} from "@/domain/models";
import { createId } from "@/shared/utils/id";
import { nowIso, todayIsoDate } from "@/shared/utils/date";

function auditEntry(action: string) {
  return { action, userId: "user", timestamp: nowIso(), changes: null };
}

function ensureAccountsActive(store: import("@/domain/models").LedgerStore, transaction: Transaction): void {
  transaction.postings.forEach((posting) => {
    const account = requireAccount(store, posting.accountId);
    if (account.status !== "ACTIVE") {
      throw new ValidationError(
        `Account ${account.id} is ${account.status.toLowerCase()} and cannot receive transactions.`
      );
    }
  });
}

/**
 * A transaction has to move money between accounts, or between locations: one account can be debited in one
 * location and credited in another (a location allocation).
 */
function movesSomething(input: Pick<CreateTransactionInput, "postings" | "details">): boolean {
  const places = input.postings.map((posting) => JSON.stringify([posting.accountId, (posting.details?.location ?? input.details?.location ?? "").trim().toLowerCase()]));
  return new Set(places).size >= 2;
}

export class TransactionServiceImpl implements TransactionService {
  constructor(private readonly repository: LedgerRepository) {}

  async createTransaction(input: CreateTransactionInput): Promise<Transaction> {
    return this.repository.mutate(async (store) => {
      validateDoubleEntry(input.postings);
      if (!movesSomething(input)) {
        throw new ValidationError("A transaction must affect at least two different accounts.");
      }
      validateTransactionPeriod(input.transactionDate);

      const createdAt = nowIso();
      const transaction: Transaction = {
        id: createId(),
        type: input.type,
        status: "DRAFT",
        transactionDate: input.transactionDate,
        dueDate: input.dueDate,
        referenceNumber: input.referenceNumber,
        memo: input.memo,
        payee: input.payee,
        accountLabel: input.accountLabel,
        paymentMethod: input.paymentMethod,
        details: input.details,
        sourceAccountId: input.sourceAccountId,
        reconcileStatus: input.reconcileStatus,
        periodId: getPeriodIdForDate(input.transactionDate),
        postings: input.postings,
        auditLog: [auditEntry("created")],
        createdAt,
        updatedAt: createdAt,
        createdBy: "user"
      };
      store.transactions.push(transaction);
      rebuildDerivedViews(store);
      return transaction;
    });
  }

  async getTransactionById(id: string): Promise<Transaction> {
    const transaction = this.repository.getStore().transactions.find((item) => item.id === id);
    if (!transaction) {
      throw new NotFoundError(`Transaction ${id} not found`);
    }
    return transaction;
  }

  async listTransactions(filter?: ListTransactionsFilter): Promise<Transaction[]> {
    const transactions = this.repository.getStore().transactions;
    if (!filter) {
      return [...transactions];
    }
    return transactions.filter((transaction) => {
      if (filter.status && transaction.status !== filter.status) return false;
      if (filter.sourceAccountId && transaction.sourceAccountId !== filter.sourceAccountId) return false;
      return true;
    });
  }

  async updateTransaction(id: string, input: UpdateTransactionInput): Promise<Transaction> {
    return this.repository.mutate(async (store) => {
      const transaction = store.transactions.find((item) => item.id === id);
      if (!transaction) {
        throw new NotFoundError(`Transaction ${id} not found`);
      }
      if (transaction.status !== "POSTED" && transaction.status !== "DRAFT") {
        throw new ValidationError(`Transaction ${id} is ${transaction.status} and cannot be edited.`);
      }
      if (transaction.reversedAt) {
        throw new ValidationError(`Transaction ${id} has been reversed and cannot be edited.`);
      }
      validateDoubleEntry(input.postings);
      if (!movesSomething(input)) {
        throw new ValidationError("A transaction must affect at least two different accounts.");
      }
      validateTransactionPeriod(input.transactionDate);
      ensureAccountsActive(store, { ...transaction, postings: input.postings });

      const previousAccountIds = transaction.postings.map((posting) => posting.accountId);
      transaction.transactionDate = input.transactionDate;
      transaction.dueDate = input.dueDate;
      transaction.referenceNumber = input.referenceNumber;
      transaction.memo = input.memo;
      transaction.payee = input.payee;
      transaction.accountLabel = input.accountLabel;
      transaction.paymentMethod = input.paymentMethod;
      transaction.details = input.details;
      transaction.sourceAccountId = input.sourceAccountId ?? transaction.sourceAccountId;
      transaction.periodId = getPeriodIdForDate(input.transactionDate);
      transaction.postings = input.postings;
      transaction.updatedAt = nowIso();
      transaction.auditLog = [...(transaction.auditLog ?? []), auditEntry("updated")];

      rebuildDerivedViews(store);
      updateAccountBalances(store, [...new Set([...previousAccountIds, ...input.postings.map((posting) => posting.accountId)])]);
      return transaction;
    });
  }

  async renamePayee(from: string, to: string, onlyTypes?: readonly TransactionType[]): Promise<number> {
    const wanted = from.trim().toLowerCase();
    const newName = to.trim();
    if (wanted === "" || newName === "") {
      throw new ValidationError("Both the old and the new payee name are required.");
    }
    return this.repository.mutate(async (store) => {
      let changed = 0;
      for (const transaction of store.transactions) {
        if (!transaction.payee || transaction.payee.trim().toLowerCase() !== wanted || transaction.payee === newName) continue;
        if (onlyTypes && !onlyTypes.includes(transaction.type)) continue;
        transaction.payee = newName;
        transaction.updatedAt = nowIso();
        transaction.auditLog = [...(transaction.auditLog ?? []), auditEntry("updated")];
        changed += 1;
      }
      if (changed > 0) rebuildDerivedViews(store);
      return changed;
    });
  }

  async postTransaction(id: string): Promise<Transaction> {
    return this.repository.mutate(async (store) => {
      const transaction = store.transactions.find((item) => item.id === id);
      if (!transaction) {
        throw new NotFoundError(`Transaction ${id} not found`);
      }
      if (transaction.status !== "DRAFT") {
        throw new ValidationError(
          `Transaction ${id} is ${transaction.status} and cannot be posted. Only DRAFT transactions can be posted.`
        );
      }
      ensureAccountsActive(store, transaction);
      validateDoubleEntry(transaction.postings);

      const postedAt = nowIso();
      transaction.status = "POSTED";
      transaction.postedAt = postedAt;
      transaction.updatedAt = postedAt;
      transaction.auditLog = [...(transaction.auditLog ?? []), auditEntry("posted")];

      rebuildDerivedViews(store);
      updateAccountBalances(
        store,
        transaction.postings.map((posting) => posting.accountId)
      );
      return transaction;
    });
  }

  async voidTransaction(id: string, label = "VOIDED"): Promise<Transaction> {
    const original = await this.getTransactionById(id);
    if (original.status === "VOIDED") {
      throw new ValidationError(`Transaction ${id} is already voided.`);
    }

    if (original.status === "DRAFT") {
      return this.repository.mutate(async (store) => {
        const transaction = store.transactions.find((item) => item.id === id);
        if (!transaction) throw new NotFoundError(`Transaction ${id} not found`);
        transaction.status = "VOIDED";
        transaction.voidedAt = nowIso();
        transaction.updatedAt = transaction.voidedAt;
        transaction.auditLog = [...(transaction.auditLog ?? []), auditEntry("voided")];
        rebuildDerivedViews(store);
        return transaction;
      });
    }

    if (original.status !== "POSTED") {
      throw new ValidationError(
        `Transaction ${id} is ${original.status} and cannot be voided. Only DRAFT or POSTED transactions can be voided.`
      );
    }

    // The memo keeps what was voided (amount, date, original memo), so it is still readable afterwards.
    const originalAmount = original.postings.filter((p) => p.type === "DEBIT").reduce((sum, p) => sum + p.amount, 0);
    // RIGHTTOOL #39 Void Memo Automation
    const voidNote = `${label} original amount $${originalAmount.toFixed(2)} dated ${original.transactionDate}${original.memo ? `: ${original.memo}` : ""}`;
    const voidTx = await this.createTransaction({
      type: original.type,
      transactionDate: todayIsoDate(),
      memo: `VOID of ${original.id}. ${voidNote}`.slice(0, 500),
      payee: original.payee,
      referenceNumber: original.referenceNumber,
      postings: original.postings.map((posting) => ({
        accountId: posting.accountId,
        type: posting.type === "DEBIT" ? "CREDIT" : "DEBIT",
        amount: posting.amount
      }))
    });
    await this.postTransaction(voidTx.id);

    return this.repository.mutate(async (store) => {
      const reversal = store.transactions.find((item) => item.id === voidTx.id);
      const originalTx = store.transactions.find((item) => item.id === id);
      if (!reversal || !originalTx) {
        throw new NotFoundError("Void reversal transaction not found");
      }
      reversal.status = "VOIDED";
      reversal.voidedAt = nowIso();
      reversal.referenceOriginalTransactionId = original.id;
      originalTx.status = "VOIDED";
      originalTx.memo = originalTx.memo?.startsWith(label) || originalTx.memo?.startsWith("VOIDED") ? originalTx.memo : voidNote.slice(0, 500);
      originalTx.voidedAt = reversal.voidedAt;
      originalTx.updatedAt = reversal.voidedAt;
      originalTx.auditLog = [...(originalTx.auditLog ?? []), auditEntry("voided")];
      rebuildDerivedViews(store);
      return originalTx;
    });
  }

  async reverseTransaction(id: string): Promise<Transaction> {
    const original = await this.getTransactionById(id);
    if (original.status !== "POSTED") {
      throw new ValidationError(
        `Transaction ${id} is ${original.status} and cannot be reversed. Only POSTED transactions can be reversed.`
      );
    }
    if (original.reversedAt) {
      throw new ValidationError(`Transaction ${id} has already been reversed.`);
    }

    const reversal = await this.createTransaction({
      type: original.type,
      transactionDate: todayIsoDate(),
      memo: `REVERSAL of ${original.id}`,
      payee: original.payee,
      referenceNumber: original.referenceNumber,
      postings: original.postings.map((posting) => ({
        accountId: posting.accountId,
        type: posting.type === "DEBIT" ? "CREDIT" : "DEBIT",
        amount: posting.amount
      }))
    });
    await this.postTransaction(reversal.id);

    return this.repository.mutate(async (store) => {
      const reversalTx = store.transactions.find((item) => item.id === reversal.id);
      const originalTx = store.transactions.find((item) => item.id === id);
      if (!reversalTx || !originalTx) {
        throw new NotFoundError("Reversal transaction not found");
      }
      const reversedAt = nowIso();
      originalTx.reversedAt = reversedAt;
      originalTx.updatedAt = reversedAt;
      originalTx.auditLog = [...(originalTx.auditLog ?? []), auditEntry("reversed")];
      reversalTx.referenceOriginalTransactionId = original.id;
      rebuildDerivedViews(store);
      return reversalTx;
    });
  }

  async createDeposit(input: Omit<CreateTransactionInput, "type">): Promise<Transaction> {
    const transaction = await this.createTransaction({ ...input, type: "DEPOSIT" });
    return this.postTransaction(transaction.id);
  }

  async createTransfer(input: Omit<CreateTransactionInput, "type">): Promise<Transaction> {
    const accounts = new Set(input.postings.map((posting) => posting.accountId));
    if (accounts.size < 2) {
      throw new ValidationError("Transfers require at least two different accounts.");
    }
    const transaction = await this.createTransaction({ ...input, type: "TRANSFER" });
    return this.postTransaction(transaction.id);
  }

  async importTransactions(input: ImportTransactionsInput): Promise<ImportTransactionsResult> {
    return this.repository.mutate(async (store) => {
      const results: ImportTransactionRowResult[] = [];

      for (const row of input.rows) {
        try {
          const isOutflow = row.amount < 0;
          const amount = Math.abs(row.amount);
          if (amount === 0) {
            throw new ValidationError("Amount must not be zero.");
          }

          // Single-category rows are just the N=1 case of a split: one leg
          // carrying the full amount. Both shapes converge on the same
          // posting-construction logic below.
          const categoryLegs = row.categorySplits ?? [{ accountId: row.categoryAccountId!, amount }];

          if (categoryLegs.some((leg) => leg.accountId === input.mainAccountId)) {
            throw new ValidationError("Main account and category account must differ.");
          }
          const splitTotal = categoryLegs.reduce((sum, leg) => sum + leg.amount, 0);
          if (Math.abs(splitTotal - amount) > 0.005) {
            throw new ValidationError(
              `Split amounts (${splitTotal.toFixed(2)}) must add up to the row amount (${amount.toFixed(2)}).`
            );
          }

          const categorySide = isOutflow ? "DEBIT" : "CREDIT";
          const postings: TransactionPostingInput[] = [
            { accountId: input.mainAccountId, type: isOutflow ? "CREDIT" : "DEBIT", amount },
            ...categoryLegs.map((leg) => ({ accountId: leg.accountId, type: categorySide as "DEBIT" | "CREDIT", amount: leg.amount }))
          ];

          validateDoubleEntry(postings);
          validateTransactionPeriod(row.transactionDate);

          postings.forEach((posting) => {
            const account = requireAccount(store, posting.accountId);
            if (account.status !== "ACTIVE") {
              throw new ValidationError(
                `Account ${account.id} is ${account.status.toLowerCase()} and cannot receive transactions.`
              );
            }
          });

          const createdAt = nowIso();
          const transaction: Transaction = {
            id: createId(),
            type: isOutflow ? "EXPENSE" : "DEPOSIT",
            status: "POSTED",
            transactionDate: row.transactionDate,
            referenceNumber: row.referenceNumber,
            memo: row.memo,
            payee: row.payee,
            sourceAccountId: input.mainAccountId,
            periodId: getPeriodIdForDate(row.transactionDate),
            postings,
            auditLog: [auditEntry("created"), auditEntry("posted")],
            createdAt,
            updatedAt: createdAt,
            postedAt: createdAt,
            createdBy: "user"
          };
          store.transactions.push(transaction);

          results.push({ clientRowId: row.clientRowId, status: "CREATED", transactionId: transaction.id });
        } catch (err) {
          results.push({
            clientRowId: row.clientRowId,
            status: "FAILED",
            error: err instanceof Error ? err.message : "Unknown error"
          });
        }
      }

      rebuildDerivedViews(store);
      updateAccountBalances(
        store,
        results
          .filter((result) => result.status === "CREATED")
          .flatMap((result) => {
            const transaction = store.transactions.find((item) => item.id === result.transactionId);
            return transaction ? transaction.postings.map((posting) => posting.accountId) : [];
          })
      );

      return {
        succeeded: results.filter((result) => result.status === "CREATED").length,
        failed: results.filter((result) => result.status === "FAILED").length,
        results
      };
    });
  }
}
