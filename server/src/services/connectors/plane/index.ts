import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest, type GovernedSendOptions } from "../rest-transport.js";
import { normalizePlaneInstanceUrl, planeOperations } from "./catalog.js";

export {
  PLANE_DEFAULT_URL,
  PLANE_METHOD,
  PLANE_TOOLS,
  isCurrentPlaneCatalogEntry,
  isPlaneConnection,
  normalizePlaneInstanceUrl,
  planeRisk,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const SLUG = /^[A-Za-z0-9_-]{1,128}$/;
const CREDENTIAL_MISSING = {
  code: "plane_credential_missing",
  message: "Reconnect Plane with a valid access token.",
  pattern: /^Bearer [^\s]+$/,
};
const UNCONFIRMED = "Read the current state in Plane before retrying.";

const PROJECT = ["id", "identifier", "name", "description", "archived_at", "member_role"];
const MEMBER = ["id", "display_name", "first_name", "last_name", "email", "role"];
const STATE = ["id", "name", "group", "color", "default", "description"];
const LABEL = ["id", "name", "color", "parent", "description"];
const CYCLE = ["id", "name", "description", "start_date", "end_date", "owned_by", "total_issues", "completed_issues"];
const MODULE = ["id", "name", "description", "status", "start_date", "target_date", "lead", "total_issues", "completed_issues"];
const WORK_ITEM = [
  "id", "sequence_id", "name", "project", "state", "priority", "assignees", "labels", "parent",
  "start_date", "target_date", "completed_at", "created_at", "updated_at", "created_by",
];
const WORK_ITEM_DETAIL = [...WORK_ITEM, "description_html"];
const SEARCH_RESULT = ["id", "name", "sequence_id", "project__identifier", "project_id"];
const COMMENT = ["id", "comment_html", "actor", "created_by", "access", "created_at", "updated_at"];

const WORK_ITEM_BODY = {
  name: "name", descriptionHtml: "description_html", stateId: "state", priority: "priority", assigneeIds: "assignees",
  labelIds: "labels", parentId: "parent", startDate: "start_date", targetDate: "target_date",
};

const failure = (status: number, code: string, message: string, details: Record<string, unknown> = {}) =>
  new HttpError(status, message, { code, ...details });

const invalidResponse = (what: string) =>
  failure(502, "plane_invalid_response", `Plane returned an unexpected ${what} response. Check that the Plane URL is your instance's address.`);

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidResponse(what);
  return value as Record<string, unknown>;
}

function pick(value: unknown, fields: string[], what: string) {
  const source = asObject(value, what);
  return Object.fromEntries(fields.filter((field) => source[field] !== undefined).map((field) => [field, source[field]]));
}

/** Plane returns `{ results, next_cursor }` for paged lists and a bare array for the rest. */
function page(body: unknown, key: string, fields: string[], what: string) {
  const paged = Array.isArray(body) ? null : asObject(body, what);
  const items = paged ? paged.results : body;
  if (!Array.isArray(items)) throw invalidResponse(what);
  return {
    count: items.length,
    [key]: items.map((item) => pick(item, fields, what)),
    nextCursor: paged?.next_page_results === true && typeof paged.next_cursor === "string" ? paged.next_cursor : null,
  };
}

/** Plane answers with everything now in the cycle or module, and silently skips work items it does not know. */
function membership(body: unknown, requested: string[], what: string) {
  if (!Array.isArray(body)) throw invalidResponse(what);
  const present = new Set(body.map((entry) => String(asObject(entry, what).issue).toLowerCase()));
  return {
    addedIds: requested.filter((workItem) => present.has(workItem.toLowerCase())),
    notAddedIds: requested.filter((workItem) => !present.has(workItem.toLowerCase())),
  };
}

const workItemBody = (args: Record<string, unknown>) => Object.fromEntries(
  Object.entries(WORK_ITEM_BODY).filter(([key]) => args[key] !== undefined).map(([key, field]) => [field, args[key]]),
);

function retryAfterSeconds(headers: Headers): number | undefined {
  const seconds = Number(headers.get("retry-after")?.trim() || Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 && seconds <= 3600 ? Math.ceil(seconds) : undefined;
}

function planeHttpError(status: number, retryAfter: number | undefined): HttpError {
  if (status >= 300 && status < 400) {
    return failure(502, "plane_redirected", "Plane redirected this request, and Paperclip did not follow it. Add Plane again with the final address, for example https:// instead of http://.");
  }
  if (status === 401) return failure(401, "plane_unauthorized", "Plane rejected the access token. Reconnect Plane with a valid, unexpired token.");
  // Plane also answers an unknown or expired token with 403.
  if (status === 403) return failure(403, "plane_forbidden", "Plane denied this request. Check that the access token is valid, that the workspace slug is right, and that the token's owner has access to that workspace and project.");
  if (status === 404) return failure(404, "plane_not_found", "Plane could not find this. Check the ids. This connection needs Plane v1.1.0 or later.");
  if (status === 429) {
    return retryAfter === undefined
      ? failure(429, "plane_rate_limited", "Plane rate limited this request. Wait before retrying.")
      : failure(429, "plane_rate_limited", `Plane rate limited this request. Retry after ${retryAfter} seconds.`, { retryAfterSeconds: retryAfter });
  }
  if (status >= 400 && status < 500) {
    return failure(status, "plane_bad_request", "Plane rejected the request. Check that states, labels, and assignees belong to this project, and that the start date is not after the due date.");
  }
  return failure(502, "plane_upstream_error", `Plane failed with HTTP ${status}.`);
}

export function planeClient(
  headers: Record<string, string>,
  request: GovernedRestRequest,
  settings: Record<string, unknown>,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const origin = normalizePlaneInstanceUrl(settings.instanceUrl);
  if (!origin) throw failure(422, "plane_invalid_instance_url", "The Plane URL must be your instance's address with no path, such as https://plane.example.com.");
  const slug = typeof settings.workspaceSlug === "string" ? settings.workspaceSlug.trim() : "";
  if (!SLUG.test(slug)) throw failure(422, "plane_invalid_workspace", "The Plane workspace slug may contain only letters, digits, '-' and '_'.");
  const { token } = extractBearerAuthorization(headers, CREDENTIAL_MISSING);

  let retryAfter: number | undefined;
  const transport = createGovernedRestTransport({
    headers,
    // Plane's REST API reads the token from X-Api-Key, not Authorization.
    request: async (url, init) => {
      const outgoing = new Headers(init.headers);
      outgoing.delete("Authorization");
      outgoing.set("X-Api-Key", token);
      const response = await request(url, { ...init, headers: outgoing });
      retryAfter = retryAfterSeconds(response.headers);
      return response;
    },
    // Every path stays inside the workspace chosen at setup.
    baseUrl: `${origin}/api/v1/workspaces/${slug}`,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: CREDENTIAL_MISSING,
      invalidEndpoint: { code: "plane_invalid_endpoint", message: "Unexpected Plane endpoint." },
      deadlineExceeded: { code: "plane_deadline_exceeded", message: "The Plane request timed out." },
      inputLimit: { code: "plane_input_limit", message: "The Plane request exceeds 4 MiB." },
      outputLimit: { code: "plane_output_limit", message: "Plane's response exceeded 4 MiB. Pass a smaller perPage." },
      outcomeUnknown: {
        code: "plane_outcome_unknown",
        transportMessage: (isWrite) => isWrite
          ? `Plane did not confirm this change. ${UNCONFIRMED}`
          : "Paperclip could not reach Plane. Check the Plane URL, and that the Paperclip server can connect to it.",
        serverErrorMessage: `Plane reported an error after this change was sent. ${UNCONFIRMED}`,
        interruptedMessage: `Plane's response was interrupted. ${UNCONFIRMED}`,
        unparseableWriteMessage: `Plane returned an unreadable response after this change was sent. ${UNCONFIRMED}`,
      },
      invalidResponse: {
        code: "plane_invalid_response",
        message: "Plane did not return JSON. Check that the Plane URL is your instance's address.",
      },
      httpError: (status) => planeHttpError(status, retryAfter),
    },
  });

  async function send(options: GovernedSendOptions): Promise<unknown> {
    try {
      return transport.sanitize((await transport.send(options)).body);
    } catch (error) {
      // Plane may have applied a change before the deadline, so a blind retry could repeat it.
      if (options.method && error instanceof HttpError && error.status === 504) {
        throw failure(502, "plane_outcome_unknown", `The Plane request timed out and may have been applied. ${UNCONFIRMED}`);
      }
      throw error;
    }
  }

  const list = async (path: string, args: Record<string, unknown>, query: Record<string, unknown> = {}) =>
    send({ path, query: { per_page: args.perPage ?? DEFAULT_PAGE_SIZE, cursor: args.cursor, ...query } });

  async function probe() {
    // One read that proves the address, the token, and the workspace together.
    const { count } = page(await list("/projects/", { perPage: 1 }), "projects", PROJECT, "project list");
    return { ok: true, instanceUrl: origin, workspaceSlug: slug, hasProjects: count > 0 };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = planeOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "plane_tool_not_found", "Plane action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw failure(422, "plane_arguments_invalid", issue ? `${issue.path.join(".") || "arguments"}: ${issue.message}` : "Invalid Plane arguments.");
    }
    const args = parsed.data as Record<string, unknown>;
    const project = `/projects/${args.projectId}`;
    const workItem = `${project}/work-items/${args.workItemId}/`;
    const requested = (args.workItemIds ?? []) as string[];

    switch (name) {
      case "plane_list_projects":
        return page(await list("/projects/", args), "projects", PROJECT, "project list");
      case "plane_list_members":
        return page(await send({ path: "/members/" }), "members", MEMBER, "member list");
      case "plane_list_states":
        return page(await list(`${project}/states/`, args), "states", STATE, "state list");
      case "plane_list_labels":
        return page(await list(`${project}/labels/`, args), "labels", LABEL, "label list");
      case "plane_list_cycles":
        return page(await list(`${project}/cycles/`, args, { cycle_view: args.view }), "cycles", CYCLE, "cycle list");
      case "plane_list_modules":
        return page(await list(`${project}/modules/`, args), "modules", MODULE, "module list");
      case "plane_list_work_items":
        return page(await list(`${project}/work-items/`, args, { order_by: args.orderBy }), "workItems", WORK_ITEM, "work item list");
      case "plane_search_work_items": {
        const body = await send({ path: "/work-items/search/", query: {
          search: args.query, limit: args.limit ?? 20, workspace_search: args.projectId ? "false" : "true", project_id: args.projectId,
        } });
        return page(asObject(body, "search").issues, "workItems", SEARCH_RESULT, "search");
      }
      case "plane_get_work_item": {
        // Plane stores project identifiers in uppercase and matches them exactly.
        const path = args.identifier ? `/work-items/${encodeURIComponent(String(args.identifier).toUpperCase())}/` : workItem;
        return pick(await send({ path }), WORK_ITEM_DETAIL, "work item");
      }
      case "plane_list_comments":
        return page(await list(`${workItem}comments/`, args), "comments", COMMENT, "comment list");
      case "plane_create_work_item":
        return pick(await send({ path: `${project}/work-items/`, method: "POST", jsonBody: workItemBody(args) }), WORK_ITEM_DETAIL, "work item");
      case "plane_update_work_item":
        return pick(await send({ path: workItem, method: "PATCH", jsonBody: workItemBody(args) }), WORK_ITEM_DETAIL, "work item");
      case "plane_add_comment":
        return pick(await send({ path: `${workItem}comments/`, method: "POST", jsonBody: { comment_html: args.commentHtml } }), COMMENT, "comment");
      case "plane_add_to_cycle":
        return membership(await send({ path: `${project}/cycles/${args.cycleId}/cycle-issues/`, method: "POST", jsonBody: { issues: requested } }), requested, "cycle");
      case "plane_add_to_module":
        return membership(await send({ path: `${project}/modules/${args.moduleId}/module-issues/`, method: "POST", jsonBody: { issues: requested } }), requested, "module");
      default:
        throw failure(404, "plane_tool_not_found", "Plane action not found.");
    }
  }

  return { probe, invoke };
}
