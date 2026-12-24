import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  PLANE_DEFAULT_URL,
  PLANE_METHOD,
  PLANE_TOOLS,
  isPlaneConnection,
  normalizePlaneInstanceUrl,
  planeClient,
  planeRisk,
} from "./index.js";

const TOKEN = "plane_api_test_token_123";
const HEADERS = { Authorization: `Bearer ${TOKEN}` };
const SETTINGS = { instanceUrl: "http://plane.internal:8080/", workspaceSlug: "acme" };
const BASE = "http://plane.internal:8080/api/v1/workspaces/acme";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const ITEM = "22222222-2222-4222-8222-222222222222";
const OTHER_ITEM = "33333333-3333-4333-8333-333333333333";
const GROUP = "44444444-4444-4444-8444-444444444444";

type Sent = { url: string; method: string; headers: Headers; body: unknown };

function client(respond: (sent: Sent) => Response | Promise<Response>, settings: Record<string, unknown> = SETTINGS) {
  const sent: Sent[] = [];
  const api = planeClient(HEADERS, async (url, init) => {
    const entry = {
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    sent.push(entry);
    return respond(entry);
  }, settings);
  return { api, sent };
}

const paged = (results: unknown[], next?: string) =>
  Response.json({ results, next_cursor: next ?? "50:1:0", next_page_results: Boolean(next) });

describe("Plane self-hosted REST connector", () => {
  it("serves only the self-hosted method and declares no delete action", () => {
    const config = { sourceTemplateKey: "plane", connectionMethodKey: PLANE_METHOD, url: PLANE_DEFAULT_URL };
    expect(restConnectorFor({ transport: "rest_api", config })?.sourceTemplateKey).toBe("plane");
    expect(isPlaneConnection({ transport: "rest_api", config: { ...config, url: `${PLANE_DEFAULT_URL}/` } })).toBe(true);
    expect(isPlaneConnection({ transport: "mcp_remote", config })).toBe(false);
    expect(isPlaneConnection({ transport: "rest_api", config: { ...config, connectionMethodKey: "mcp-api-key" } })).toBe(false);
    expect(isPlaneConnection({ transport: "rest_api", config: { ...config, url: "https://other.example.test" } })).toBe(false);

    const risks = PLANE_TOOLS.map((tool) => planeRisk(tool.name));
    expect(risks.filter((risk) => risk === "read")).toHaveLength(10);
    expect(risks.filter((risk) => risk === "write")).toHaveLength(5);
    expect(planeRisk("plane_unknown")).toBe("destructive");
  });

  it.each([
    ["https://plane.example.com", "https://plane.example.com"],
    [" https://Plane.Example.com./ ", "https://plane.example.com"],
    ["http://10.0.0.5:8080/", "http://10.0.0.5:8080"],
    ["https://plane.example.com/acme/projects", null],
    ["https://plane.example.com?x=1", null],
    ["https://user:pass@plane.example.com", null],
    ["ftp://plane.example.com", null],
    ["plane.example.com", null],
    ["", null],
    [undefined, null],
  ])("normalizes the instance URL %s", (input, expected) => {
    expect(normalizePlaneInstanceUrl(input)).toBe(expected);
  });

  it("refuses bad settings before it sends the token", () => {
    const send = () => { throw new Error("must not send"); };
    expect(() => client(send, { workspaceSlug: "acme" })).toThrow(/Plane URL/);
    expect(() => client(send, { instanceUrl: "https://plane.example.com", workspaceSlug: "../admin" })).toThrow(/workspace slug/);
    expect(() => planeClient({}, send as never, SETTINGS)).toThrow(/valid access token/);
  });

  it("probes the configured instance and workspace with X-Api-Key only", async () => {
    const { api, sent } = client(() => paged([]));
    expect(await api.probe()).toEqual({ ok: true, instanceUrl: "http://plane.internal:8080", workspaceSlug: "acme", hasProjects: false });
    expect(sent[0]!.url).toBe(`${BASE}/projects/?per_page=1`);
    expect(sent[0]!.headers.get("x-api-key")).toBe(TOKEN);
    expect(sent[0]!.headers.has("authorization")).toBe(false);
  });

  it.each([
    ["plane_list_projects", {}, "/projects/?per_page=50", "projects"],
    ["plane_list_states", { projectId: PROJECT }, `/projects/${PROJECT}/states/?per_page=50`, "states"],
    ["plane_list_labels", { projectId: PROJECT, perPage: 5 }, `/projects/${PROJECT}/labels/?per_page=5`, "labels"],
    ["plane_list_cycles", { projectId: PROJECT, view: "current" }, `/projects/${PROJECT}/cycles/?per_page=50&cycle_view=current`, "cycles"],
    ["plane_list_modules", { projectId: PROJECT }, `/projects/${PROJECT}/modules/?per_page=50`, "modules"],
    ["plane_list_work_items", { projectId: PROJECT, orderBy: "-updated_at", cursor: "50:1:0" },
      `/projects/${PROJECT}/work-items/?per_page=50&cursor=50%3A1%3A0&order_by=-updated_at`, "workItems"],
    ["plane_list_comments", { projectId: PROJECT, workItemId: ITEM }, `/projects/${PROJECT}/work-items/${ITEM}/comments/?per_page=50`, "comments"],
  ])("%s reads one page", async (name, args, path, key) => {
    const { api, sent } = client(() => paged([{ id: ITEM, internal_field: "hidden" }], "50:2:0"));
    expect(await api.invoke(name, args)).toEqual({ count: 1, [key]: [{ id: ITEM }], nextCursor: "50:2:0" });
    expect(sent.map((entry) => [entry.method, entry.url])).toEqual([["GET", `${BASE}${path}`]]);
  });

  it("reads the lists that Plane returns as bare arrays and drops the cursor on the last page", async () => {
    const member = { id: ITEM, display_name: "Ada", role: 20 };
    const members = client(() => Response.json([{ ...member, avatar: "x" }]));
    expect(await members.api.invoke("plane_list_members", {})).toEqual({ count: 1, members: [member], nextCursor: null });
    expect(members.sent[0]!.url).toBe(`${BASE}/members/`);
    const cycles = client(() => Response.json([{ id: GROUP, name: "Sprint 1" }]));
    expect(await cycles.api.invoke("plane_list_cycles", { projectId: PROJECT, view: "current" })).toMatchObject({ count: 1, nextCursor: null });
    expect(await client(() => paged([])).api.invoke("plane_list_projects", {})).toMatchObject({ nextCursor: null });
  });

  it("searches one project or the whole workspace", async () => {
    const { api, sent } = client(() => Response.json({ issues: [{ id: ITEM, name: "Login", sequence_id: 12, workspace__slug: "acme" }] }));
    expect(await api.invoke("plane_search_work_items", { query: "login" })).toEqual({
      count: 1, workItems: [{ id: ITEM, name: "Login", sequence_id: 12 }], nextCursor: null,
    });
    await api.invoke("plane_search_work_items", { query: "login", projectId: PROJECT, limit: 5 });
    expect(sent.map((entry) => entry.url)).toEqual([
      `${BASE}/work-items/search/?search=login&limit=20&workspace_search=true`,
      `${BASE}/work-items/search/?search=login&limit=5&workspace_search=false&project_id=${PROJECT}`,
    ]);
  });

  it("gets a work item by identifier or by id, and requires exactly one of them", async () => {
    const { api, sent } = client(() => Response.json({ id: ITEM, description_html: "<p>Hi</p>", sort_order: 1 }));
    expect(await api.invoke("plane_get_work_item", { identifier: "proj-12" })).toEqual({ id: ITEM, description_html: "<p>Hi</p>" });
    await api.invoke("plane_get_work_item", { projectId: PROJECT, workItemId: ITEM });
    expect(sent.map((entry) => entry.url)).toEqual([`${BASE}/work-items/PROJ-12/`, `${BASE}/projects/${PROJECT}/work-items/${ITEM}/`]);
    for (const args of [{}, { projectId: PROJECT }, { identifier: "PROJ-12", projectId: PROJECT, workItemId: ITEM }, { identifier: "../../users-1" }]) {
      await expect(api.invoke("plane_get_work_item", args)).rejects.toMatchObject({ status: 422 });
    }
    expect(sent).toHaveLength(2);
  });

  it("creates, updates, and comments with Plane's field names", async () => {
    const { api, sent } = client(() => Response.json({ id: ITEM }, { status: 201 }));
    await api.invoke("plane_create_work_item", {
      projectId: PROJECT, name: "Fix login", descriptionHtml: "<p>Steps</p>", stateId: GROUP, priority: "high",
      assigneeIds: [ITEM], labelIds: [GROUP], parentId: OTHER_ITEM, startDate: "2026-12-01", targetDate: "2026-12-31",
    });
    await api.invoke("plane_update_work_item", { projectId: PROJECT, workItemId: ITEM, targetDate: null, assigneeIds: [] });
    await api.invoke("plane_add_comment", { projectId: PROJECT, workItemId: ITEM, commentHtml: "<p>Done</p>" });
    expect(sent.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: "POST", url: `${BASE}/projects/${PROJECT}/work-items/`, body: {
        name: "Fix login", description_html: "<p>Steps</p>", state: GROUP, priority: "high", assignees: [ITEM],
        labels: [GROUP], parent: OTHER_ITEM, start_date: "2026-12-01", target_date: "2026-12-31",
      } },
      { method: "PATCH", url: `${BASE}/projects/${PROJECT}/work-items/${ITEM}/`, body: { assignees: [], target_date: null } },
      { method: "POST", url: `${BASE}/projects/${PROJECT}/work-items/${ITEM}/comments/`, body: { comment_html: "<p>Done</p>" } },
    ]);
    await expect(api.invoke("plane_update_work_item", { projectId: PROJECT, workItemId: ITEM })).rejects.toMatchObject({ status: 422 });
    await expect(api.invoke("plane_create_work_item", { projectId: PROJECT, name: "x", workspace: "other" })).rejects.toMatchObject({ status: 422 });
    expect(sent).toHaveLength(3);
  });

  it.each([
    ["plane_add_to_cycle", { cycleId: GROUP }, `cycles/${GROUP}/cycle-issues/`],
    ["plane_add_to_module", { moduleId: GROUP }, `modules/${GROUP}/module-issues/`],
  ])("%s reports the work items that Plane skipped", async (name, target, path) => {
    const { api, sent } = client(() => Response.json([{ id: GROUP, issue: ITEM }]));
    expect(await api.invoke(name, { projectId: PROJECT, ...target, workItemIds: [ITEM, OTHER_ITEM] }))
      .toEqual({ addedIds: [ITEM], notAddedIds: [OTHER_ITEM] });
    expect(sent[0]).toMatchObject({ method: "POST", url: `${BASE}/projects/${PROJECT}/${path}`, body: { issues: [ITEM, OTHER_ITEM] } });
  });

  it.each([
    [301, 502, /https:\/\//], [400, 400, /rejected the request/], [401, 401, /access token/], [403, 403, /access token is valid.*workspace slug/],
    [404, 404, /v1\.1\.0/], [429, 429, /Wait/], [500, 502, /HTTP 500/],
  ])("explains HTTP %i without echoing Plane's body", async (upstream, status, message) => {
    const { api } = client(() => new Response(`secret ${TOKEN}`, { status: upstream }));
    const error = await api.probe().catch((caught: Error) => caught) as Error & { status: number };
    expect(error.status).toBe(status);
    expect(error.message).toMatch(message);
    expect(JSON.stringify(error) + error.message).not.toContain(TOKEN);
  });

  it("keeps Retry-After on a rate limit", async () => {
    const { api } = client(() => new Response(null, { status: 429, headers: { "Retry-After": "41" } }));
    await expect(api.probe()).rejects.toMatchObject({ status: 429, details: { retryAfterSeconds: 41 } });
  });

  it("says when the address answers with a web page instead of the API", async () => {
    const { api } = client(() => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }));
    await expect(api.probe()).rejects.toThrow(/did not return JSON/);
  });

  it("removes the token from responses", async () => {
    const { api } = client(() => Response.json({ id: ITEM, name: `leak ${TOKEN}` }));
    expect(JSON.stringify(await api.invoke("plane_get_work_item", { identifier: "PROJ-1" }))).not.toContain(TOKEN);
  });

  it("does not invite a blind retry when a write is unconfirmed", async () => {
    const args = { projectId: PROJECT, name: "Fix login" };
    for (const respond of [() => new Response(null, { status: 502 }), () => Promise.reject(new Error("socket closed"))]) {
      await expect(client(respond).api.invoke("plane_create_work_item", args)).rejects.toMatchObject({
        status: 502, details: { code: "plane_outcome_unknown" },
      });
    }
    const slow = planeClient(HEADERS, () => new Promise(() => {}), SETTINGS, AbortSignal.timeout(5_000), Date.now() + 20);
    await expect(slow.invoke("plane_create_work_item", args)).rejects.toMatchObject({ details: { code: "plane_outcome_unknown" } });
    const slowRead = planeClient(HEADERS, () => new Promise(() => {}), SETTINGS, AbortSignal.timeout(5_000), Date.now() + 20);
    await expect(slowRead.probe()).rejects.toMatchObject({ status: 504 });
  });
});
