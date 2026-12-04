import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createApp } from "../src/http/app";
import { getSql } from "../src/infra/postgres/client";
import {
  createConfirmedUser,
  deleteUser,
  localSupabaseStackIsReachable,
  SUPABASE_URL,
  type TestUser
} from "./helpers/supabase-test-auth";

/**
 * Integration tests for the customer directory (Sales & Get Paid /
 * Customer Hub ▸ Customers) -- the AR mirror of Vendors. Scoped to the
 * caller's CURRENTLY ACTIVE company only, same rule as vendors.ts.
 *
 * Requires a local Supabase stack (`bunx supabase start`); skips with a
 * warning instead of failing if it isn't reachable.
 */
describe("Customer routes (directory scoped to the active company)", () => {
  let app: ReturnType<typeof createApp>;
  let reachable = false;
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
        "Local Supabase/Postgres not reachable at " + SUPABASE_URL + " -- skipping customers integration tests. Run `bunx supabase start` to enable them."
      );
      return;
    }
    app = createApp();
  });

  afterAll(async () => {
    if (!reachable) return;
    for (const tenantId of createdTenantIds) {
      await getSql()`delete from tenants where id = ${tenantId}`.catch(() => {});
    }
    for (const userId of createdUserIds) {
      await deleteUser(userId);
    }
  });

  test("list is empty for a fresh company", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("empty");

    const res = await app.request("/api/customers", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test("create adds a customer to the active company's list", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("create");

    const createRes = await app.request("/api/customers", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Jane Smith", companyName: "Smith Consulting" })
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { name: string; companyName?: string; status: string };
    expect(created.name).toBe("Jane Smith");
    expect(created.companyName).toBe("Smith Consulting");
    expect(created.status).toBe("ACTIVE");

    const list = (await (await app.request("/api/customers", { headers })).json()) as Array<{ name: string }>;
    expect(list.map((c) => c.name)).toEqual(["Jane Smith"]);
  });

  test("create requires only a name", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("minimal");

    const res = await app.request("/api/customers", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Just A Name" })
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { name: string; email?: string };
    expect(created.name).toBe("Just A Name");
    expect(created.email).toBeUndefined();
  });

  test("PATCH updates a subset of fields and can archive", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("patch");

    const created = (await (
      await app.request("/api/customers", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Original Name", email: "original@example.com" })
      })
    ).json()) as { id: string };

    const patchRes = await app.request(`/api/customers/${created.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "555-0100" })
    });
    const patched = (await patchRes.json()) as { name: string; email?: string; phone?: string };
    expect(patched.name).toBe("Original Name");
    expect(patched.email).toBe("original@example.com");
    expect(patched.phone).toBe("555-0100");

    const archiveRes = await app.request(`/api/customers/${created.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ status: "ARCHIVED" })
    });
    expect(((await archiveRes.json()) as { status: string }).status).toBe("ARCHIVED");
  });

  test("DELETE removes a customer", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("delete");

    const created = (await (
      await app.request("/api/customers", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Disposable Customer" })
      })
    ).json()) as { id: string };

    const deleteRes = await app.request(`/api/customers/${created.id}`, { method: "DELETE", headers });
    expect(deleteRes.status).toBe(204);

    const list = (await (await app.request("/api/customers", { headers })).json()) as unknown[];
    expect(list).toEqual([]);
  });

  test("operations on an unknown customerId return 404", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("unknown-id");
    const fakeId = crypto.randomUUID();

    expect(
      (
        await app.request(`/api/customers/${fakeId}`, {
          method: "PATCH",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "x" })
        })
      ).status
    ).toBe(404);
    expect((await app.request(`/api/customers/${fakeId}`, { method: "DELETE", headers })).status).toBe(404);
  });

  test("list only shows the currently active company's customers, not other companies'", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("scoping");

    await app.request("/api/customers", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Primary Co Customer" })
    });

    await app.request("/api/companies", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Second Co" })
    });
    await app.request("/api/companies/Second%20Co/switch", { method: "POST", headers });
    await app.request("/api/customers", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Second Co Customer" })
    });

    const secondCoList = (await (await app.request("/api/customers", { headers })).json()) as Array<{ name: string }>;
    expect(secondCoList.map((c) => c.name)).toEqual(["Second Co Customer"]);

    await app.request("/api/companies/company/switch", { method: "POST", headers });
    const primaryList = (await (await app.request("/api/customers", { headers })).json()) as Array<{ name: string }>;
    expect(primaryList.map((c) => c.name)).toEqual(["Primary Co Customer"]);
  });

  test("deleting a company cascades to its customers", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("cascade");

    await app.request("/api/companies", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Disposable Co" })
    });
    await app.request("/api/companies/Disposable%20Co/switch", { method: "POST", headers });
    const created = (await (
      await app.request("/api/customers", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Doomed Customer" })
      })
    ).json()) as { id: string };

    await app.request("/api/companies/company/switch", { method: "POST", headers });
    await app.request("/api/companies/Disposable%20Co", { method: "DELETE", headers });

    const res = await app.request(`/api/customers/${created.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "should 404" })
    });
    expect(res.status).toBe(404);
  });

  const json = (headers: HeadersInit) => ({ ...headers, "Content-Type": "application/json" });
  async function create(headers: HeadersInit, body: Record<string, unknown>) {
    return app.request("/api/customers", { method: "POST", headers: json(headers), body: JSON.stringify(body) });
  }
  async function patch(headers: HeadersInit, id: string, body: Record<string, unknown>) {
    return app.request(`/api/customers/${id}`, { method: "PATCH", headers: json(headers), body: JSON.stringify(body) });
  }

  test("every field of the customer panel is saved and returned", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("allfields");

    const res = await create(headers, {
      name: "Jane Smith",
      title: "Ms",
      firstName: "Jane",
      middleName: "Q",
      lastName: "Smith",
      suffix: "Jr",
      companyName: "Smith LLC",
      email: "jane@example.com",
      phone: "555-0100",
      cc: "cc@example.com",
      bcc: "bcc@example.com",
      mobile: "555-0101",
      fax: "555-0102",
      other: "other",
      website: "https://smith.example",
      printName: "Jane Q. Smith",
      emailMarketingConsent: true,
      street1: "1 Main St",
      street2: "Suite 2",
      city: "Austin",
      state: "TX",
      zip: "78701",
      country: "USA",
      shippingSameAsBilling: false,
      shippingStreet1: "9 Dock Rd",
      shippingCity: "Houston",
      shippingState: "TX",
      shippingZip: "77001",
      notes: "Pays late",
      paymentMethod: "Check",
      terms: "NET_30",
      deliveryOption: "SEND_LATER",
      language: "English",
      taxExemptionDetails: "Resale cert 123"
    });
    expect(res.status).toBe(200);
    const c = (await res.json()) as Record<string, unknown>;
    expect(c).toMatchObject({
      name: "Jane Smith",
      title: "Ms",
      firstName: "Jane",
      middleName: "Q",
      lastName: "Smith",
      suffix: "Jr",
      companyName: "Smith LLC",
      email: "jane@example.com",
      cc: "cc@example.com",
      website: "https://smith.example",
      printName: "Jane Q. Smith",
      emailMarketingConsent: true,
      address: "1 Main St, Suite 2, Austin, TX 78701, USA",
      shippingSameAsBilling: false,
      shippingAddress: "9 Dock Rd, Houston, TX 77001",
      notes: "Pays late",
      paymentMethod: "Check",
      terms: "NET_30",
      deliveryOption: "SEND_LATER",
      language: "English",
      taxExemptionDetails: "Resale cert 123",
      isSubCustomer: false,
      billWithParent: false
    });
  });

  test("shipping follows the billing address when 'same as billing' is on", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("shipsame");
    const c = (await (await create(headers, { name: "Same", street1: "5 Oak Ave", city: "Reno" })).json()) as { id: string; address?: string; shippingAddress?: string; shippingSameAsBilling: boolean };
    expect(c.shippingSameAsBilling).toBe(true);
    expect(c.shippingAddress).toBe("5 Oak Ave, Reno");

    const moved = (await (await patch(headers, c.id, { city: "Sparks" })).json()) as { address?: string; shippingAddress?: string };
    expect(moved.address).toBe("5 Oak Ave, Sparks");
    expect(moved.shippingAddress).toBe("5 Oak Ave, Sparks");

    const apart = (await (await patch(headers, c.id, { shippingSameAsBilling: false, shippingStreet1: "7 Elm", shippingCity: "Elko" })).json()) as { address?: string; shippingAddress?: string };
    expect(apart.address).toBe("5 Oak Ave, Sparks");
    expect(apart.shippingAddress).toBe("7 Elm, Elko");
  });

  test("an emptied field is cleared, a missing one is kept", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("clear");
    const c = (await (await create(headers, { name: "Clear Me", email: "a@b.co", phone: "555", notes: "n", terms: "NET_15" })).json()) as { id: string };

    const res = await patch(headers, c.id, { email: null, notes: "", terms: null });
    const after = (await res.json()) as { email?: string; phone?: string; notes?: string; terms?: string };
    expect(after.email).toBeUndefined();
    expect(after.notes).toBeUndefined();
    expect(after.terms).toBeUndefined();
    expect(after.phone).toBe("555");
  });

  test("a sub-customer needs a parent in the same company, and never its own", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("sub");
    const parent = (await (await create(headers, { name: "Parent Co" })).json()) as { id: string };

    expect((await create(headers, { name: "Orphan", isSubCustomer: true })).status).toBe(400);
    const child = (await (await create(headers, { name: "Child", isSubCustomer: true, parentCustomerId: parent.id, billWithParent: true })).json()) as { id: string; parentCustomerId?: string; billWithParent: boolean };
    expect(child.parentCustomerId).toBe(parent.id);
    expect(child.billWithParent).toBe(true);

    expect((await patch(headers, child.id, { parentCustomerId: child.id })).status).toBe(400);
    // the parent can't become a child of its own child
    expect((await patch(headers, parent.id, { isSubCustomer: true, parentCustomerId: child.id })).status).toBe(400);

    // turning sub-customer off drops the parent link
    const free = (await (await patch(headers, child.id, { isSubCustomer: false })).json()) as { parentCustomerId?: string; billWithParent: boolean };
    expect(free.parentCustomerId).toBeUndefined();
    expect(free.billWithParent).toBe(false);

    // a parent from another company is refused
    const other = await bootstrapUser("sub-other");
    const foreign = (await (await create(other.headers, { name: "Foreign" })).json()) as { id: string };
    expect((await create(headers, { name: "Bad Link", isSubCustomer: true, parentCustomerId: foreign.id })).status).toBe(400);
  });

  test("marketing consent needs an email", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("consent");
    expect((await create(headers, { name: "No Email", emailMarketingConsent: true })).status).toBe(400);
    const ok = (await (await create(headers, { name: "With Email", email: "x@y.co", emailMarketingConsent: true })).json()) as { id: string };
    expect((await patch(headers, ok.id, { email: null })).status).toBe(400);
  });

  test("values outside the allowed lists are rejected", async () => {
    if (!reachable) return;
    const { headers } = await bootstrapUser("invalid");
    expect((await create(headers, { name: "Bad Terms", terms: "NET_99" })).status).toBe(400);
    expect((await create(headers, { name: "Bad Delivery", deliveryOption: "CARRIER_PIGEON" })).status).toBe(400);
    expect((await create(headers, { name: "" })).status).toBe(400);
  });
});
