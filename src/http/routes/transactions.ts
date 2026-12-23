import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getServices } from "@/http/context";
import { guardLinkedPaymentRows, guardLinkedPaymentUpdate, reopenPaidDocuments } from "@/http/linked-payments";
import { guardReconciledEntry, guardReconciledTransaction } from "@/http/reconciled-guard";
import {
  batchDeleteRegisterEntriesInputSchema,
  batchUpdateRegisterEntriesInputSchema,
  createTransactionInputSchema,
  errorResponseSchema,
  importTransactionsInputSchema,
  importTransactionsResultSchema,
  ledgerPostingSchema,
  registerEntrySchema,
  setReconcileStatusInputSchema,
  transactionSchema,
  transactionStatusSchema,
  updateRegisterEntryInputSchema,
  updateTransactionInputSchema
} from "@/domain/models";

const omitType = createTransactionInputSchema.omit({ type: true });

const transactionListRoute = createRoute({
  method: "get",
  path: "/api/transactions",
  request: {
    query: zod.object({
      status: transactionStatusSchema.optional(),
      sourceAccountId: zod.string().uuid().optional()
    })
  },
  responses: {
    200: {
      content: { "application/json": { schema: zod.array(transactionSchema) } },
      description: "List transactions"
    }
  }
});

const transactionImportRoute = createRoute({
  method: "post",
  path: "/api/transactions/import",
  request: {
    body: { content: { "application/json": { schema: importTransactionsInputSchema } } }
  },
  responses: {
    200: {
      content: { "application/json": { schema: importTransactionsResultSchema } },
      description: "Import result"
    },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "Error" }
  }
});

const transactionCreateRoute = createRoute({
  method: "post",
  path: "/api/transactions",
  request: {
    body: { content: { "application/json": { schema: createTransactionInputSchema } } }
  },
  responses: {
    201: {
      content: { "application/json": { schema: transactionSchema } },
      description: "Created transaction"
    },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "Error" }
  }
});

const transactionGetRoute = createRoute({
  method: "get",
  path: "/api/transactions/{transactionId}",
  request: { params: zod.object({ transactionId: zod.string().uuid() }) },
  responses: {
    200: { content: { "application/json": { schema: transactionSchema } }, description: "Transaction" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "Not found" }
  }
});

const transactionUpdateRoute = createRoute({
  method: "put",
  path: "/api/transactions/{transactionId}",
  request: {
    params: zod.object({ transactionId: zod.string().uuid() }),
    body: { content: { "application/json": { schema: updateTransactionInputSchema } } }
  },
  responses: {
    200: { content: { "application/json": { schema: transactionSchema } }, description: "Updated transaction" },
    400: { content: { "application/json": { schema: errorResponseSchema } }, description: "Error" },
    404: { content: { "application/json": { schema: errorResponseSchema } }, description: "Not found" }
  }
});

const transactionPostRoute = createRoute({
  method: "post",
  path: "/api/transactions/{transactionId}/post",
  request: { params: zod.object({ transactionId: zod.string().uuid() }) },
  responses: {
    200: { content: { "application/json": { schema: transactionSchema } }, description: "Posted" }
  }
});

const transactionVoidRoute = createRoute({
  method: "post",
  path: "/api/transactions/{transactionId}/void",
  request: { params: zod.object({ transactionId: zod.string().uuid() }) },
  responses: {
    200: { content: { "application/json": { schema: transactionSchema } }, description: "Voided" }
  }
});

const transactionReverseRoute = createRoute({
  method: "post",
  path: "/api/transactions/{transactionId}/reverse",
  request: { params: zod.object({ transactionId: zod.string().uuid() }) },
  responses: {
    200: { content: { "application/json": { schema: transactionSchema } }, description: "Reversed" }
  }
});

const transferRoute = createRoute({
  method: "post",
  path: "/api/transfers",
  request: { body: { content: { "application/json": { schema: omitType } } } },
  responses: {
    201: { content: { "application/json": { schema: transactionSchema } }, description: "Transfer" }
  }
});

const depositRoute = createRoute({
  method: "post",
  path: "/api/deposits",
  request: { body: { content: { "application/json": { schema: omitType } } } },
  responses: {
    201: { content: { "application/json": { schema: transactionSchema } }, description: "Deposit" }
  }
});

const expenseRoute = createRoute({
  method: "post",
  path: "/api/expenses",
  request: {
    body: {
      content: {
        "application/json": {
          schema: omitType.extend({ type: zod.literal("EXPENSE").optional() })
        }
      }
    }
  },
  responses: {
    201: { content: { "application/json": { schema: transactionSchema } }, description: "Expense" }
  }
});

const registerUpdateRoute = createRoute({
  method: "patch",
  path: "/api/register/{entryId}",
  request: {
    params: zod.object({ entryId: zod.string().uuid() }),
    body: { content: { "application/json": { schema: updateRegisterEntryInputSchema } } }
  },
  responses: {
    200: { content: { "application/json": { schema: registerEntrySchema } }, description: "Updated entry" }
  }
});

// POST (not PATCH/DELETE with a body): these take a list of ids, and POST is
// the verb every client/proxy handles a request body for. Static segment, so
// it can't be mistaken for /api/register/{entryId}.
const registerBatchUpdateRoute = createRoute({
  method: "post",
  path: "/api/register/batch-update",
  request: {
    body: { content: { "application/json": { schema: batchUpdateRegisterEntriesInputSchema } } }
  },
  responses: {
    200: {
      content: { "application/json": { schema: zod.array(registerEntrySchema) } },
      description: "Updated entries (all or none)"
    }
  }
});

const registerBatchDeleteRoute = createRoute({
  method: "post",
  path: "/api/register/batch-delete",
  request: {
    body: { content: { "application/json": { schema: batchDeleteRegisterEntriesInputSchema } } }
  },
  responses: {
    200: {
      content: { "application/json": { schema: zod.array(registerEntrySchema) } },
      description: "Deleted entries (all or none)"
    }
  }
});

const registerReconcileRoute = createRoute({
  method: "post",
  path: "/api/register/{entryId}/reconcile",
  request: {
    params: zod.object({ entryId: zod.string().uuid() }),
    body: { content: { "application/json": { schema: setReconcileStatusInputSchema } } }
  },
  responses: {
    200: { content: { "application/json": { schema: registerEntrySchema } }, description: "Reconcile status" }
  }
});

const registerDeleteRoute = createRoute({
  method: "delete",
  path: "/api/register/{entryId}",
  request: { params: zod.object({ entryId: zod.string().uuid() }) },
  responses: {
    200: { content: { "application/json": { schema: registerEntrySchema } }, description: "Deleted entry" }
  }
});

const transactionDetailRoute = createRoute({
  method: "get",
  path: "/api/transactions/{transactionId}/detail",
  request: { params: zod.object({ transactionId: zod.string().uuid() }) },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: zod.object({
            transaction: transactionSchema,
            postings: zod.array(ledgerPostingSchema),
            registerEntries: zod.array(registerEntrySchema)
          })
        }
      },
      description: "Transaction detail"
    }
  }
});

export function transactionRoutes(app: OpenAPIHono): void {
  app.openapi(transactionListRoute, async (context) => {
    const { status, sourceAccountId } = context.req.valid("query");
    const transactions = await getServices(context).transactionService.listTransactions(
      status || sourceAccountId ? { status, sourceAccountId } : undefined
    );
    return context.json(transactions, 200);
  });

  app.openapi(transactionImportRoute, async (context) => {
    const input = context.req.valid("json");
    const result = await getServices(context).transactionService.importTransactions(input);
    return context.json(result, 200);
  });

  app.openapi(transactionCreateRoute, async (context) => {
    const input = context.req.valid("json");
    const transaction = await getServices(context).transactionService.createTransaction(input);
    return context.json(transaction, 201);
  });

  app.openapi(transactionGetRoute, async (context) => {
    const { transactionId } = context.req.valid("param");
    const transaction = await getServices(context).transactionService.getTransactionById(transactionId);
    return context.json(transaction, 200);
  });

  app.openapi(transactionUpdateRoute, async (context) => {
    const { transactionId } = context.req.valid("param");
    const input = context.req.valid("json");
    await guardReconciledTransaction(context, transactionId);
    await guardLinkedPaymentUpdate(context, transactionId, input.postings);
    const transaction = await getServices(context).transactionService.updateTransaction(transactionId, input);
    return context.json(transaction, 200);
  });

  app.openapi(transactionPostRoute, async (context) => {
    const { transactionId } = context.req.valid("param");
    const transaction = await getServices(context).transactionService.postTransaction(transactionId);
    return context.json(transaction, 200);
  });

  app.openapi(transactionVoidRoute, async (context) => {
    const { transactionId } = context.req.valid("param");
    await guardReconciledTransaction(context, transactionId);
    // RIGHTTOOL #116 Custom Void Memo Automation Name
    // Optional ?label= (RightTool's custom void memo name): the word the void memo starts with. Letters, digits, spaces and a few marks only.
    const asked = context.req.query("label")?.trim() ?? "";
    const label = /^[\w .,&'-]{1,30}$/.test(asked) ? asked : undefined;
    const transaction = await getServices(context).transactionService.voidTransaction(transactionId, label);
    await reopenPaidDocuments(context, [transactionId]);
    return context.json(transaction, 200);
  });

  app.openapi(transactionReverseRoute, async (context) => {
    const { transactionId } = context.req.valid("param");
    await guardReconciledTransaction(context, transactionId);
    const transaction = await getServices(context).transactionService.reverseTransaction(transactionId);
    await reopenPaidDocuments(context, [transactionId]);
    return context.json(transaction, 200);
  });

  app.openapi(transferRoute, async (context) => {
    const input = context.req.valid("json");
    const transaction = await getServices(context).transactionService.createTransfer(input);
    return context.json(transaction, 201);
  });

  app.openapi(depositRoute, async (context) => {
    const input = context.req.valid("json");
    const transaction = await getServices(context).transactionService.createDeposit(input);
    return context.json(transaction, 201);
  });

  app.openapi(expenseRoute, async (context) => {
    const input = context.req.valid("json");
    const services = getServices(context);
    const transaction = await services.transactionService.createTransaction({
      ...input,
      type: "EXPENSE"
    });
    const posted = await services.transactionService.postTransaction(transaction.id);
    return context.json(posted, 201);
  });

  app.openapi(registerUpdateRoute, async (context) => {
    const { entryId } = context.req.valid("param");
    const input = context.req.valid("json");
    await guardReconciledEntry(context, entryId);
    await guardLinkedPaymentRows(context, [{ entryId, ...input }]);
    const entry = await getServices(context).registerService.updateRegisterEntry(entryId, input);
    return context.json(entry, 200);
  });

  // No guardReconciledEntry here: a batch only ever accepts pending entries
  // (the service rejects cleared/reconciled ones outright), so there's no
  // "reconciled -- continue anyway?" case to confirm.
  app.openapi(registerBatchUpdateRoute, async (context) => {
    const { updates } = context.req.valid("json");
    await guardLinkedPaymentRows(context, updates);
    const entries = await getServices(context).registerService.batchUpdateRegisterEntries(updates);
    return context.json(entries, 200);
  });

  app.openapi(registerBatchDeleteRoute, async (context) => {
    const { entryIds } = context.req.valid("json");
    const entries = await getServices(context).registerService.batchDeleteRegisterEntries(entryIds);
    await reopenPaidDocuments(context, entries.map((entry) => entry.transactionId));
    return context.json(entries, 200);
  });

  app.openapi(registerReconcileRoute, async (context) => {
    const { entryId } = context.req.valid("param");
    const { status } = context.req.valid("json");
    // "R" can be set by hand, as in QBO and RightTool (the screen warns first).
    // Such an entry counts toward the reconciled balance although no statement
    // records it. Changing an existing R entry stays a confirmed change.
    await guardReconciledEntry(context, entryId);
    const entry = await getServices(context).registerService.setReconcileStatus(entryId, status);
    return context.json(entry, 200);
  });

  app.openapi(registerDeleteRoute, async (context) => {
    const { entryId } = context.req.valid("param");
    await guardReconciledEntry(context, entryId);
    const entry = await getServices(context).registerService.deleteRegisterEntry(entryId);
    await reopenPaidDocuments(context, [entry.transactionId]);
    return context.json(entry, 200);
  });

  app.openapi(transactionDetailRoute, async (context) => {
    const { transactionId } = context.req.valid("param");
    const detail = await getServices(context).registerService.getTransactionDetail(transactionId);
    return context.json(detail, 200);
  });
}
