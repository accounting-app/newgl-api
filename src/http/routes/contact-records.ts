import { createRoute, z as zod } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";

import { getLedgerName, getTenantId } from "@/http/context";
import { errorResponseSchema } from "@/domain/models";
import { getSql } from "@/infra/postgres/client";

// What hangs off a customer or a vendor: the company's custom fields, and each contact's notes and tasks.
// Scoped to the caller's currently active company, like customers.ts and vendors.ts.

const KINDS = ["customers", "vendors"] as const;
type ContactPath = (typeof KINDS)[number];
const TABLE: Record<ContactPath, "customers" | "vendors"> = { customers: "customers", vendors: "vendors" };
const KIND_OF: Record<ContactPath, "CUSTOMER" | "VENDOR"> = { customers: "CUSTOMER", vendors: "VENDOR" };
const FK: Record<ContactPath, "customer_id" | "vendor_id"> = { customers: "customer_id", vendors: "vendor_id" };
/** QuickBooks allows three custom fields per kind of contact. */
export const MAX_CUSTOM_FIELDS = 3;

const notFound = { content: { "application/json": { schema: errorResponseSchema } }, description: "Not found for this company" };
const badRequest = { content: { "application/json": { schema: errorResponseSchema } }, description: "The request doesn't fit" };
const contactParams = zod.object({ kind: zod.enum(KINDS), contactId: zod.string().uuid() });

// ---- custom fields

const customFieldSchema = zod.object({ id: zod.string().uuid(), kind: zod.enum(["CUSTOMER", "VENDOR"]), name: zod.string(), createdAt: zod.string() });
type CustomFieldRow = { id: string; kind: "CUSTOMER" | "VENDOR"; name: string; created_at: Date };
const serializeField = (row: CustomFieldRow) => ({ id: row.id, kind: row.kind, name: row.name, createdAt: row.created_at.toISOString() });

const listFieldsRoute = createRoute({
  method: "get",
  path: "/api/custom-fields",
  request: { query: zod.object({ kind: zod.enum(["CUSTOMER", "VENDOR"]).optional() }) },
  responses: { 200: { content: { "application/json": { schema: zod.array(customFieldSchema) } }, description: "The company's custom fields" } }
});
const createFieldRoute = createRoute({
  method: "post",
  path: "/api/custom-fields",
  request: { body: { content: { "application/json": { schema: zod.object({ kind: zod.enum(["CUSTOMER", "VENDOR"]), name: zod.string().trim().min(1).max(60) }) } }, required: true } },
  responses: { 200: { content: { "application/json": { schema: customFieldSchema } }, description: "The new custom field" }, 400: badRequest, 404: notFound }
});
const renameFieldRoute = createRoute({
  method: "patch",
  path: "/api/custom-fields/{fieldId}",
  request: { params: zod.object({ fieldId: zod.string().uuid() }), body: { content: { "application/json": { schema: zod.object({ name: zod.string().trim().min(1).max(60) }) } }, required: true } },
  responses: { 200: { content: { "application/json": { schema: customFieldSchema } }, description: "The renamed custom field" }, 400: badRequest, 404: notFound }
});
const removeFieldRoute = createRoute({
  method: "delete",
  path: "/api/custom-fields/{fieldId}",
  request: { params: zod.object({ fieldId: zod.string().uuid() }) },
  responses: { 204: { description: "Custom field removed, with its values on every contact" }, 404: notFound }
});

// ---- notes

const commentSchema = zod.object({ id: zod.string(), author: zod.string(), text: zod.string(), createdAt: zod.string() });
const noteSchema = zod.object({
  id: zod.string().uuid(),
  title: zod.string().optional(),
  body: zod.string(),
  author: zod.string().optional(),
  starred: zod.boolean(),
  comments: zod.array(commentSchema),
  createdAt: zod.string(),
  updatedAt: zod.string()
});
type NoteRow = { id: string; title: string | null; body: string; author: string | null; starred: boolean; comments: unknown; created_at: Date; updated_at: Date };
const NOTE_COLUMNS = "n.id, n.title, n.body, n.author, n.starred, n.comments, n.created_at, n.updated_at";
const serializeNote = (row: NoteRow) => ({
  id: row.id,
  title: row.title ?? undefined,
  body: row.body,
  author: row.author ?? undefined,
  starred: row.starred,
  comments: (row.comments ?? []) as zod.infer<typeof commentSchema>[],
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString()
});
const noteWritable = {
  title: zod.string().trim().max(200).nullable().optional(),
  body: zod.string().max(20000).optional(),
  author: zod.string().trim().max(200).nullable().optional(),
  starred: zod.boolean().optional(),
  comments: zod.array(commentSchema).max(500).optional()
};

const listNotesRoute = createRoute({
  method: "get",
  path: "/api/contacts/{kind}/{contactId}/notes",
  request: { params: contactParams },
  responses: { 200: { content: { "application/json": { schema: zod.array(noteSchema) } }, description: "The contact's notes, newest first" }, 404: notFound }
});
const createNoteRoute = createRoute({
  method: "post",
  path: "/api/contacts/{kind}/{contactId}/notes",
  request: { params: contactParams, body: { content: { "application/json": { schema: zod.object(noteWritable) } }, required: true } },
  responses: { 200: { content: { "application/json": { schema: noteSchema } }, description: "The new note" }, 404: notFound }
});
const updateNoteRoute = createRoute({
  method: "patch",
  path: "/api/contact-notes/{noteId}",
  request: { params: zod.object({ noteId: zod.string().uuid() }), body: { content: { "application/json": { schema: zod.object(noteWritable) } }, required: true } },
  responses: { 200: { content: { "application/json": { schema: noteSchema } }, description: "The updated note" }, 404: notFound }
});
const deleteNoteRoute = createRoute({
  method: "delete",
  path: "/api/contact-notes/{noteId}",
  request: { params: zod.object({ noteId: zod.string().uuid() }) },
  responses: { 204: { description: "Note deleted" }, 404: notFound }
});

// ---- tasks

const taskSchema = zod.object({
  id: zod.string().uuid(),
  title: zod.string(),
  priority: zod.enum(["Low", "Medium", "High"]),
  assignedTo: zod.string(),
  /** yyyy-mm-dd, or empty for no due date. */
  dueDate: zod.string(),
  createdAt: zod.string()
});
type TaskRow = { id: string; title: string; priority: "Low" | "Medium" | "High"; assigned_to: string; due_date: Date | string | null; created_at: Date };
const TASK_COLUMNS = "t.id, t.title, t.priority, t.assigned_to, t.due_date, t.created_at";
const serializeTask = (row: TaskRow) => ({
  id: row.id,
  title: row.title,
  priority: row.priority,
  assignedTo: row.assigned_to,
  dueDate: row.due_date === null ? "" : typeof row.due_date === "string" ? row.due_date.slice(0, 10) : row.due_date.toISOString().slice(0, 10),
  createdAt: row.created_at.toISOString()
});
const dueDateInput = zod.string().regex(/^(\d{4}-\d{2}-\d{2})?$/, "Use a yyyy-mm-dd date.");
const taskCreateSchema = zod.object({
  title: zod.string().trim().min(1).max(300),
  priority: zod.enum(["Low", "Medium", "High"]).optional(),
  assignedTo: zod.string().trim().max(200).optional(),
  dueDate: dueDateInput.nullable().optional()
});
const taskUpdateSchema = taskCreateSchema.partial();

const listTasksRoute = createRoute({
  method: "get",
  path: "/api/contacts/{kind}/{contactId}/tasks",
  request: { params: contactParams },
  responses: { 200: { content: { "application/json": { schema: zod.array(taskSchema) } }, description: "The contact's tasks, by due date" }, 404: notFound }
});
const createTaskRoute = createRoute({
  method: "post",
  path: "/api/contacts/{kind}/{contactId}/tasks",
  request: { params: contactParams, body: { content: { "application/json": { schema: taskCreateSchema } }, required: true } },
  responses: { 200: { content: { "application/json": { schema: taskSchema } }, description: "The new task" }, 404: notFound }
});
const updateTaskRoute = createRoute({
  method: "patch",
  path: "/api/contact-tasks/{taskId}",
  request: { params: zod.object({ taskId: zod.string().uuid() }), body: { content: { "application/json": { schema: taskUpdateSchema } }, required: true } },
  responses: { 200: { content: { "application/json": { schema: taskSchema } }, description: "The updated task" }, 404: notFound }
});
const deleteTaskRoute = createRoute({
  method: "delete",
  path: "/api/contact-tasks/{taskId}",
  request: { params: zod.object({ taskId: zod.string().uuid() }) },
  responses: { 204: { description: "Task deleted" }, 404: notFound }
});

export function contactRecordRoutes(app: OpenAPIHono): void {
  // The database client is looked up on first use, so building the app never needs a database.
  const sql = new Proxy(function () {}, {
    apply: (_target, _this, args) => (getSql() as unknown as (...a: unknown[]) => unknown)(...args),
    get: (_target, prop) => {
      const real = getSql() as unknown as Record<string | symbol, unknown>;
      const value = real[prop];
      return typeof value === "function" ? value.bind(real) : value;
    }
  }) as unknown as ReturnType<typeof getSql>;

  /** The active company's ledger id, or null. */
  async function activeLedgerId(tenantId: string, ledgerName: string): Promise<string | null> {
    const rows = await sql`select id from ledgers where tenant_id = ${tenantId} and name = ${ledgerName} limit 1`;
    return rows.length === 0 ? null : (rows[0] as { id: string }).id;
  }
  /** The contact's ledger id when it belongs to the active company. */
  async function contactLedgerId(tenantId: string, ledgerName: string, kind: ContactPath, contactId: string): Promise<string | null> {
    const rows = await sql.unsafe(
      `select c.ledger_id from ${TABLE[kind]} c join ledgers l on l.id = c.ledger_id where l.tenant_id = $1 and l.name = $2 and c.id = $3 limit 1`,
      [tenantId, ledgerName, contactId]
    );
    return rows.length === 0 ? null : (rows[0] as { ledger_id: string }).ledger_id;
  }

  // ---- custom fields
  app.openapi(listFieldsRoute, async (context) => {
    const { kind } = context.req.valid("query");
    const rows = await sql.unsafe(
      `select f.id, f.kind, f.name, f.created_at from custom_fields f join ledgers l on l.id = f.ledger_id
       where l.tenant_id = $1 and l.name = $2 and ($3::text is null or f.kind = $3) order by f.created_at asc`,
      [getTenantId(context), getLedgerName(context), kind ?? null]
    );
    return context.json(rows.map((row: unknown) => serializeField(row as CustomFieldRow)), 200);
  });

  app.openapi(createFieldRoute, async (context) => {
    const { kind, name } = context.req.valid("json");
    const ledgerId = await activeLedgerId(getTenantId(context), getLedgerName(context));
    if (!ledgerId) return context.json({ error: "No active company for this request" }, 404);
    const existing = await sql`select lower(name) as name from custom_fields where ledger_id = ${ledgerId} and kind = ${kind}`;
    if (existing.length >= MAX_CUSTOM_FIELDS) return context.json({ error: `You can have up to ${MAX_CUSTOM_FIELDS} custom fields for ${kind === "CUSTOMER" ? "customers" : "vendors"}.` }, 400);
    if (existing.some((row: unknown) => (row as { name: string }).name === name.toLowerCase())) return context.json({ error: "A custom field with this name already exists." }, 400);
    const rows = await sql`insert into custom_fields (ledger_id, kind, name) values (${ledgerId}, ${kind}, ${name}) returning id, kind, name, created_at`;
    return context.json(serializeField(rows[0] as CustomFieldRow), 200);
  });

  app.openapi(renameFieldRoute, async (context) => {
    const { fieldId } = context.req.valid("param");
    const { name } = context.req.valid("json");
    const found = await sql`
      select f.id, f.ledger_id, f.kind from custom_fields f join ledgers l on l.id = f.ledger_id
      where l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)} and f.id = ${fieldId} limit 1`;
    if (found.length === 0) return context.json({ error: `No custom field '${fieldId}' for this company` }, 404);
    const field = found[0] as { ledger_id: string; kind: "CUSTOMER" | "VENDOR" };
    const clash = await sql`select 1 from custom_fields where ledger_id = ${field.ledger_id} and kind = ${field.kind} and lower(name) = ${name.toLowerCase()} and id <> ${fieldId}`;
    if (clash.length > 0) return context.json({ error: "A custom field with this name already exists." }, 400);
    const rows = await sql`update custom_fields set name = ${name} where id = ${fieldId} returning id, kind, name, created_at`;
    return context.json(serializeField(rows[0] as CustomFieldRow), 200);
  });

  app.openapi(removeFieldRoute, async (context) => {
    const { fieldId } = context.req.valid("param");
    const found = await sql`
      select f.id, f.kind from custom_fields f join ledgers l on l.id = f.ledger_id
      where l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)} and f.id = ${fieldId} limit 1`;
    if (found.length === 0) return context.json({ error: `No custom field '${fieldId}' for this company` }, 404);
    const table = (found[0] as { kind: "CUSTOMER" | "VENDOR" }).kind === "CUSTOMER" ? "customers" : "vendors";
    await sql.begin(async (tx) => {
      await tx.unsafe(`update ${table} set custom_values = custom_values - $1 where custom_values ? $1`, [fieldId]);
      await tx`delete from custom_fields where id = ${fieldId}`;
    });
    return context.body(null, 204);
  });

  // ---- notes
  app.openapi(listNotesRoute, async (context) => {
    const { kind, contactId } = context.req.valid("param");
    if (!(await contactLedgerId(getTenantId(context), getLedgerName(context), kind, contactId))) return context.json({ error: `No such contact '${contactId}' for this company` }, 404);
    const rows = await sql.unsafe(`select ${NOTE_COLUMNS} from contact_notes n where n.${FK[kind]} = $1 order by n.created_at desc`, [contactId]);
    return context.json(rows.map((row: unknown) => serializeNote(row as NoteRow)), 200);
  });

  app.openapi(createNoteRoute, async (context) => {
    const { kind, contactId } = context.req.valid("param");
    const input = context.req.valid("json");
    const ledgerId = await contactLedgerId(getTenantId(context), getLedgerName(context), kind, contactId);
    if (!ledgerId) return context.json({ error: `No such contact '${contactId}' for this company` }, 404);
    const rows = await sql.unsafe(
      `insert into contact_notes (ledger_id, ${FK[kind]}, title, body, author, starred, comments) values ($1, $2, $3, $4, $5, $6, $7::jsonb)
       returning id, title, body, author, starred, comments, created_at, updated_at`,
      [ledgerId, contactId, input.title?.trim() || null, input.body ?? "", input.author?.trim() || null, input.starred ?? false, JSON.stringify(input.comments ?? [])]
    );
    return context.json(serializeNote(rows[0] as NoteRow), 200);
  });

  app.openapi(updateNoteRoute, async (context) => {
    const { noteId } = context.req.valid("param");
    const patch = context.req.valid("json");
    const found = await sql`
      select n.id from contact_notes n join ledgers l on l.id = n.ledger_id
      where l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)} and n.id = ${noteId} limit 1`;
    if (found.length === 0) return context.json({ error: `No note '${noteId}' for this company` }, 404);
    const changes: Record<string, unknown> = {};
    if (patch.title !== undefined) changes.title = patch.title?.trim() || null;
    if (patch.body !== undefined) changes.body = patch.body;
    if (patch.author !== undefined) changes.author = patch.author?.trim() || null;
    if (patch.starred !== undefined) changes.starred = patch.starred;
    const columns = Object.keys(changes);
    const assignments = columns.map((column, i) => `${column} = $${i + 1}`);
    const values = columns.map((column) => changes[column]);
    if (patch.comments !== undefined) {
      assignments.push(`comments = $${values.length + 1}::jsonb`);
      values.push(JSON.stringify(patch.comments));
    }
    // Only a change to the note itself counts as an edit; a comment or a star leaves "updated" alone.
    const edited = patch.title !== undefined || patch.body !== undefined;
    const rows = await sql.unsafe(
      `update contact_notes set ${[...assignments, ...(edited ? ["updated_at = now()"] : [])].join(", ") || "id = id"} where id = $${values.length + 1}
       returning id, title, body, author, starred, comments, created_at, updated_at`,
      [...values, noteId]
    );
    return context.json(serializeNote(rows[0] as NoteRow), 200);
  });

  app.openapi(deleteNoteRoute, async (context) => {
    const { noteId } = context.req.valid("param");
    const rows = await sql`
      delete from contact_notes n using ledgers l
      where n.ledger_id = l.id and l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)} and n.id = ${noteId} returning n.id`;
    if (rows.length === 0) return context.json({ error: `No note '${noteId}' for this company` }, 404);
    return context.body(null, 204);
  });

  // ---- tasks
  app.openapi(listTasksRoute, async (context) => {
    const { kind, contactId } = context.req.valid("param");
    if (!(await contactLedgerId(getTenantId(context), getLedgerName(context), kind, contactId))) return context.json({ error: `No such contact '${contactId}' for this company` }, 404);
    const rows = await sql.unsafe(`select ${TASK_COLUMNS} from contact_tasks t where t.${FK[kind]} = $1 order by t.due_date asc nulls last, t.created_at asc`, [contactId]);
    return context.json(rows.map((row: unknown) => serializeTask(row as TaskRow)), 200);
  });

  app.openapi(createTaskRoute, async (context) => {
    const { kind, contactId } = context.req.valid("param");
    const input = context.req.valid("json");
    const ledgerId = await contactLedgerId(getTenantId(context), getLedgerName(context), kind, contactId);
    if (!ledgerId) return context.json({ error: `No such contact '${contactId}' for this company` }, 404);
    const rows = await sql.unsafe(
      `insert into contact_tasks (ledger_id, ${FK[kind]}, title, priority, assigned_to, due_date) values ($1, $2, $3, $4, $5, $6)
       returning id, title, priority, assigned_to, due_date, created_at`,
      [ledgerId, contactId, input.title, input.priority ?? "Medium", input.assignedTo ?? "", input.dueDate || null]
    );
    return context.json(serializeTask(rows[0] as TaskRow), 200);
  });

  app.openapi(updateTaskRoute, async (context) => {
    const { taskId } = context.req.valid("param");
    const patch = context.req.valid("json");
    const found = await sql`
      select t.id from contact_tasks t join ledgers l on l.id = t.ledger_id
      where l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)} and t.id = ${taskId} limit 1`;
    if (found.length === 0) return context.json({ error: `No task '${taskId}' for this company` }, 404);
    const changes: Record<string, unknown> = {};
    if (patch.title !== undefined) changes.title = patch.title;
    if (patch.priority !== undefined) changes.priority = patch.priority;
    if (patch.assignedTo !== undefined) changes.assigned_to = patch.assignedTo;
    if (patch.dueDate !== undefined) changes.due_date = patch.dueDate || null;
    const columns = Object.keys(changes);
    const rows =
      columns.length === 0
        ? await sql.unsafe(`select ${TASK_COLUMNS} from contact_tasks t where t.id = $1`, [taskId])
        : await sql.unsafe(
            `update contact_tasks set ${columns.map((column, i) => `${column} = $${i + 1}`).join(", ")} where id = $${columns.length + 1}
             returning id, title, priority, assigned_to, due_date, created_at`,
            [...columns.map((column) => changes[column]), taskId]
          );
    return context.json(serializeTask(rows[0] as TaskRow), 200);
  });

  app.openapi(deleteTaskRoute, async (context) => {
    const { taskId } = context.req.valid("param");
    const rows = await sql`
      delete from contact_tasks t using ledgers l
      where t.ledger_id = l.id and l.tenant_id = ${getTenantId(context)} and l.name = ${getLedgerName(context)} and t.id = ${taskId} returning t.id`;
    if (rows.length === 0) return context.json({ error: `No task '${taskId}' for this company` }, 404);
    return context.body(null, 204);
  });
}
