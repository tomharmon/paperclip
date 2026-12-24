import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

/** Plane Cloud's API origin. The catalog needs a fixed address; requests go to the instance in the connection settings. */
export const PLANE_DEFAULT_URL = "https://api.plane.so";
export const PLANE_METHOD = "rest-self-hosted";

const id = (what: string) => z.string().trim().uuid().describe(what);
const projectId = id("Project id from plane_list_projects.");
const workItemId = id("Work item id (a UUID, not an identifier such as PROJ-12).");
const perPage = z.number().int().min(1).max(100).optional().describe("Results per page (1 to 100, default 50).");
const cursor = z.string().trim().regex(/^-?\d+:-?\d+:-?\d+$/, "Expected a cursor from a previous call.").optional()
  .describe("nextCursor from the previous call.");
const date = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a date as YYYY-MM-DD.");
const html = z.string().trim().min(1).max(100_000);
const title = z.string().trim().min(1).max(255);
const workItemIds = z.array(id("Work item id.")).min(1).max(100).describe("Work item ids (1 to 100).");

const workItemFields = {
  descriptionHtml: html.optional().describe("Description as HTML, for example <p>Steps to reproduce</p>."),
  stateId: id("State id from plane_list_states.").optional(),
  priority: z.enum(["urgent", "high", "medium", "low", "none"]).optional(),
  assigneeIds: z.array(id("User id from plane_list_members.")).max(50).optional()
    .describe("User ids. On an update this replaces the current assignees; an empty list clears them."),
  labelIds: z.array(id("Label id from plane_list_labels.")).max(50).optional()
    .describe("Label ids. On an update this replaces the current labels; an empty list clears them."),
  parentId: id("Parent work item id. Null clears it.").nullable().optional(),
  startDate: date.nullable().optional().describe("Start date as YYYY-MM-DD. Null clears it."),
  targetDate: date.nullable().optional().describe("Due date as YYYY-MM-DD. Null clears it."),
};

function operation(name: string, label: string, description: string, risk: "read" | "write", schema: z.ZodType) {
  return { name: `plane_${name}`, title: label, description, risk, schema };
}

const projectList = z.object({ projectId, perPage, cursor }).strict();

export const planeOperations = [
  operation("list_projects", "List Plane projects",
    "List the projects in the connected Plane workspace. Start here to find the project id that the other tools take.",
    "read", z.object({ perPage, cursor }).strict()),
  operation("list_members", "List Plane members",
    "List the members of the connected Plane workspace with their user ids, to assign work items.",
    "read", z.object({}).strict()),
  operation("list_states", "List Plane states",
    "List a project's workflow states and their groups (backlog, unstarted, started, completed, cancelled).",
    "read", projectList),
  operation("list_labels", "List Plane labels", "List the labels in a Plane project.", "read", projectList),
  operation("list_cycles", "List Plane cycles",
    "List a project's cycles (sprints), optionally only the current, upcoming, completed, draft, or incomplete ones.",
    "read", z.object({
      projectId,
      view: z.enum(["all", "current", "upcoming", "completed", "draft", "incomplete"]).optional().describe("Which cycles to return (default all)."),
      perPage,
      cursor,
    }).strict()),
  operation("list_modules", "List Plane modules", "List the modules in a Plane project.", "read", projectList),
  operation("list_work_items", "List Plane work items",
    "List a project's work items, newest first unless orderBy is set. Descriptions are left out; read one with plane_get_work_item.",
    "read", z.object({
      projectId,
      orderBy: z.enum(["created_at", "-created_at", "updated_at", "-updated_at", "priority", "-priority"]).optional()
        .describe("Sort order. A leading minus reverses it."),
      perPage,
      cursor,
    }).strict()),
  operation("search_work_items", "Search Plane work items",
    "Search work items by title, number, or project identifier, in one project or across the workspace. Descriptions and comments are not searched.",
    "read", z.object({
      query: z.string().trim().min(1).max(255).describe("Text to find in a title, or a work item number."),
      projectId: projectId.optional(),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum results (1 to 100, default 20)."),
    }).strict()),
  operation("get_work_item", "Get Plane work item",
    "Get one work item with its description. Pass identifier (such as PROJ-12), or projectId with workItemId.",
    "read", z.object({
      identifier: z.string().trim().regex(/^[^\s/?#%-]{1,32}-\d{1,10}$/, "Expected an identifier such as PROJ-12.").optional()
        .describe("Human-readable identifier, such as PROJ-12."),
      projectId: projectId.optional(),
      workItemId: workItemId.optional(),
    }).strict().superRefine((value, ctx) => {
      const byId = Boolean(value.projectId && value.workItemId) && !value.identifier;
      const byIdentifier = Boolean(value.identifier) && !value.projectId && !value.workItemId;
      if (!byId && !byIdentifier) {
        ctx.addIssue({ code: "custom", path: [], message: "Provide identifier, or projectId with workItemId." });
      }
    })),
  operation("list_comments", "List Plane comments", "List the comments on a work item.",
    "read", z.object({ projectId, workItemId, perPage, cursor }).strict()),
  operation("create_work_item", "Create Plane work item", "Create a work item in a Plane project.",
    "write", z.object({ projectId, name: title.describe("Title (1 to 255 characters)."), ...workItemFields }).strict()),
  operation("update_work_item", "Update Plane work item",
    "Change a work item's title, description, state, priority, assignees, labels, parent, or dates. Only the fields you pass change.",
    "write", z.object({ projectId, workItemId, name: title.optional().describe("New title (1 to 255 characters)."), ...workItemFields })
      .strict().refine(
        ({ projectId: _project, workItemId: _workItem, ...changes }) => Object.values(changes).some((value) => value !== undefined),
        "Provide at least one field to change.",
      )),
  operation("add_comment", "Comment on Plane work item", "Add a comment to a work item.",
    "write", z.object({ projectId, workItemId, commentHtml: html.describe("Comment as HTML, for example <p>Fixed in v2.</p>.") }).strict()),
  operation("add_to_cycle", "Add work items to Plane cycle",
    "Put work items in a cycle. A work item that is already in another cycle moves to this one. A completed cycle accepts no work items. Check notAddedIds in the result.",
    "write", z.object({ projectId, cycleId: id("Cycle id from plane_list_cycles."), workItemIds }).strict()),
  operation("add_to_module", "Add work items to Plane module",
    "Put work items in a module. Some Plane versions move a work item out of its current module. Check notAddedIds in the result.",
    "write", z.object({ projectId, moduleId: id("Module id from plane_list_modules."), workItemIds }).strict()),
];

export const PLANE_TOOLS = planeOperations.map(({ name, title: label, description, risk, schema }) => ({
  name,
  title: label,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: false, idempotentHint: risk === "read", openWorldHint: true },
}));

const contracts = new Map(planeOperations.map(({ name, risk }, index) => {
  const tool = PLANE_TOOLS[index]!;
  return [name, { riskLevel: risk, versionHash: descriptorHash(tool, risk), schemaHash: stableHash(tool.inputSchema) }];
}));

export function planeRisk(name: string): "read" | "write" | "destructive" {
  return contracts.get(name)?.riskLevel ?? "destructive";
}

export function isCurrentPlaneCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = contracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isPlaneConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "plane"
    && connection.config.connectionMethodKey === PLANE_METHOD
    // Setup stores the catalog address with a trailing slash.
    && normalizePlaneInstanceUrl(connection.config.url) === PLANE_DEFAULT_URL;
}

/** The instance origin, or null when the setting is not a plain http(s) origin. */
export function normalizePlaneInstanceUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  // "plane.example.com." names the same host but would miss exact-host checks.
  const hostname = url.hostname.replace(/\.+$/, "");
  if (!hostname) return null;
  url.hostname = hostname;
  return url.origin;
}
