import { OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";

import { requestLogger } from "@/http/middleware";
import { tenantContext } from "@/http/middleware/auth";

import type { ServiceContainer } from "@/application/service-container";
import { errorHandler } from "@/http/error-handler";
import {
  debugRoutes,
  accountRoutes,
  ledgerRoutes,
  openApiRoutes,
  transactionRoutes,
  healthRoutes,
  ledgerDownloadRoutes,
  tenantRoutes,
  ledgerRoutesV2,
  aiRoutes,
  companyRoutes,
  bankRuleRoutes,
  excludedFeedRowRoutes,
  ledgerFileRoutes,
  vendorRoutes,
  mileageRoutes,
  billApprovalRoutes,
  companyDataRoutes,
  documentRoutes,
  billRoutes,
  receiptRoutes,
  customerRoutes,
  contactRecordRoutes,
  productServiceRoutes,
  productCategoryRoutes,
  trackingListRoutes,
  bookmarkRoutes,
  invoiceRoutes,
  estimateRoutes,
  employeeRoutes,
  reconciliationRoutes,
  reconciliationDraftRoutes,
  recurringTemplateRoutes,
  chartCleanupLogRoutes,
  emailRoutes,
  paymentRoutes,
  bankFeedRoutes,
  receiptInboxRoutes
} from "@/http/routes";

// `defaultServices` is a test-mode escape hatch: existing tests and scripts
// (tests/helpers/create-test-app.ts, scripts/generate-openapi.ts) predate
// multi-tenancy and build one repository directly with no auth. Passing it
// here makes every request use that fixed container, bypassing auth and
// tenant resolution entirely. Production (src/index.ts) calls createApp()
// with no argument, so every request goes through the real Supabase-JWT +
// membership-lookup path in tenantContext().
export function createApp(defaultServices?: ServiceContainer) {
  const app = new OpenAPIHono();

  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "X-Debug-Password", "Authorization", "X-Confirm-Reconciled"]
    })
  );
  app.use("*", requestLogger());
  app.use("*", tenantContext(defaultServices));

  app.onError(errorHandler);

  openApiRoutes(app);
  healthRoutes(app);
  debugRoutes(app);
  tenantRoutes(app);

  accountRoutes(app);
  transactionRoutes(app);
  ledgerRoutes(app);
  ledgerDownloadRoutes(app);
  ledgerRoutesV2(app);
  aiRoutes(app);
  companyRoutes(app);
  bankRuleRoutes(app);
  excludedFeedRowRoutes(app);
  ledgerFileRoutes(app);
  vendorRoutes(app);
  mileageRoutes(app);
  billApprovalRoutes(app);
  companyDataRoutes(app);
  documentRoutes(app);
  billRoutes(app);
  receiptRoutes(app);
  customerRoutes(app);
  contactRecordRoutes(app);
  productServiceRoutes(app);
  productCategoryRoutes(app);
  trackingListRoutes(app);
  bookmarkRoutes(app);
  invoiceRoutes(app);
  estimateRoutes(app);
  employeeRoutes(app);
  reconciliationRoutes(app);
  reconciliationDraftRoutes(app);
  recurringTemplateRoutes(app);
  chartCleanupLogRoutes(app);
  emailRoutes(app);
  paymentRoutes(app);
  bankFeedRoutes(app);
  receiptInboxRoutes(app);
  return app;
}
