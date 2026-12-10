import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import { startNewglAiForTests, type NewglAiTestServer } from "./helpers/newgl-ai-process";
import {
  createConfirmedUser,
  deleteUser,
  localSupabaseStackIsReachable,
  SUPABASE_URL,
  type TestUser
} from "./helpers/supabase-test-auth";

/**
 * Integration tests for Phase 4 (AI_INTEGRATION_PLAN.md Part 7, feature #1):
 * POST /api/ai/column-mapping. Spawns a real newgl-ai process (AI_TEST_MODE=true,
 * see tests/helpers/newgl-ai-process.ts) so the whole chain -- auth, tenant
 * resolution, plan-limit lookup, the internal proxy call, quota enforcement --
 * runs for real, without ever touching the real Anthropic API.
 */

const CSV_HEADER = ["Date", "Description", "Amount", "Check #"];
const SAMPLE_ROWS = [["2024-01-01", "Coffee Shop", "-4.50", "1001"]];

describe("Autofill: POST /api/ai/document-extract", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
  let newglAi: NewglAiTestServer | null = null;
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  async function bootstrapUser(prefix: string): Promise<{ user: TestUser; headers: HeadersInit; tenantId: string }> {
    const user = await createConfirmedUser(`${prefix}-${crypto.randomUUID()}@example.com`, "password123!");
    createdUserIds.push(user.id);
    const headers = { Authorization: `Bearer ${user.accessToken}` };
    const res = await app.request("/api/tenants/bootstrap", { method: "POST", headers });
    const body = (await res.json()) as { id: string };
    createdTenantIds.push(body.id);
    return { user, headers, tenantId: body.id };
  }

  beforeAll(async () => {
    reachable = await localSupabaseStackIsReachable();
    if (!reachable) {
      console.warn(
        "Local Supabase/Postgres not reachable at " +
          SUPABASE_URL +
          " -- skipping AI column-mapping integration tests. Run `bunx supabase start` to enable them."
      );
      return;
    }

    newglAi = await startNewglAiForTests();
    if (!newglAi) {
      reachable = false;
      console.warn("Could not start a newgl-ai test instance -- skipping AI column-mapping integration tests.");
      return;
    }

    process.env.NEWGL_AI_URL = newglAi.baseUrl;
    process.env.INTERNAL_SERVICE_TOKEN = newglAi.internalToken;
    app = createApp();
  });

  afterAll(async () => {
    newglAi?.stop();
    if (!reachable) return;
    for (const tenantId of createdTenantIds) {
      await getSql()`delete from tenants where id = ${tenantId}`.catch(() => {});
    }
    for (const userId of createdUserIds) {
      await deleteUser(userId);
    }
  });

  const file = { mediaType: "application/pdf", dataBase64: "JVBERi0xLjQKJSBmYWtlIGludm9pY2U=" };

  test("reads a document into validated bill fields", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("docx-ok");
    const res = await app.request("/api/ai/document-extract", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(file) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { extraction: { vendor: string; total: number; date: string; lines: unknown[] }; keySource: string };
    expect(body.extraction.vendor).toBe("Acme Supplies");
    expect(body.extraction.total).toBe(125.5);
    expect(body.extraction.date).toBe("2026-12-01");
    expect(body.extraction.lines).toHaveLength(2);
    expect(body.keySource).toBe("platform");
  });

  test("rejects an unsupported file type", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("docx-bad");
    const res = await app.request("/api/ai/document-extract", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ ...file, mediaType: "text/html" }) });
    expect(res.status).toBe(400);
  });

  test("returns 402 once the free quota is used up", async () => {
    if (!reachable) return;
    const { headers, tenantId } = await bootstrapUser("docx-quota");
    await getSql()`insert into ai_usage (tenant_id, feature, model, key_source, actions) values (${tenantId}, 'document-extract', 'claude-opus-4-8', 'platform', 200)`;
    const res = await app.request("/api/ai/document-extract", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(file) });
    expect(res.status).toBe(402);
  });
});
