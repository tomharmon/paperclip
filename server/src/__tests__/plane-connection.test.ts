import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { companyMemberships, heartbeatRuns } from "@paperclipai/db";
import { PLANE_TOOLS } from "../services/connectors/plane/index.js";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import {
  createRunFixture, createToolGatewayDbHarness, describeToolGatewayEmbeddedPostgres, runSessionInput, testToolActionSigningSecret,
} from "./helpers/tool-gateway-service-harness.js";

const TOKEN = "plane_api_fixture_secret";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const actor = { actorType: "user" as const, actorId: "plane-reviewer" };
const credentialValues = { "credentials.authorization": TOKEN };

describeToolGatewayEmbeddedPostgres("self-hosted Plane connection", () => {
  const harness = createToolGatewayDbHarness();
  const seen: Array<{ method: string; path: string; key: unknown; authorization: unknown }> = [];
  let plane: Server;
  let instanceUrl: string;

  // A real listener on a private http:// address, so requests pass through the production network guard.
  beforeEach(async () => {
    seen.length = 0;
    plane = createServer((req, res) => {
      seen.push({ method: req.method!, path: req.url!, key: req.headers["x-api-key"], authorization: req.headers.authorization });
      const allowed = req.headers["x-api-key"] === TOKEN && req.url!.startsWith("/api/v1/workspaces/acme/");
      res.writeHead(allowed ? (req.method === "POST" ? 201 : 200) : 403, { "Content-Type": "application/json" });
      res.end(JSON.stringify(!allowed ? { detail: "denied" }
        : req.method === "POST" ? { id: PROJECT, name: "Fix login" }
          : { results: [{ id: PROJECT, identifier: "PROJ", name: "Launch" }], next_cursor: "50:1:0", next_page_results: false }));
    });
    await new Promise<void>((resolve) => plane.listen(0, "127.0.0.1", resolve));
    instanceUrl = `http://localhost:${(plane.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    plane.closeAllConnections();
    await new Promise((resolve) => plane.close(resolve));
  });

  const input = (configValues: Record<string, string>) => ({
    galleryKey: "plane", connectionMethodKey: "rest-self-hosted", credentialValues, configValues,
  });

  it("sets up against a private http address with a port and runs actions through the gateway", async () => {
    const { db } = harness;
    const { company, agent, run } = await createRunFixture(db);
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: actor.actorId, membershipRole: "admin", status: "active" });
    await db.update(heartbeatRuns).set({ responsibleUserId: actor.actorId }).where(eq(heartbeatRuns.id, run.id));
    const service = toolAccessService(db);
    const connected = await service.connectGalleryApp(company.id, input({ instanceUrl, workspaceSlug: "acme" }), actor);
    expect(connected.catalog.map((entry) => entry.toolName).sort()).toEqual(PLANE_TOOLS.map((tool) => tool.name).sort());
    expect(JSON.stringify(await service.getConnection(connected.connectionId))).not.toContain(TOKEN);

    await service.finishGalleryAppConnection(company.id, connected.connectionId, {
      enabledCatalogEntryIds: connected.catalog.map((entry) => entry.id), askFirstCatalogEntryIds: [], access: { agentIds: [agent.id] },
    }, actor);
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: testToolActionSigningSecret });
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const tools = await gateway.listToolsForSession(session.token);
    const call = (name: string, parameters: unknown) => gateway.executeTool({
      sessionToken: session.token, tool: tools.find((tool) => tool.upstreamToolName === name)!.name, parameters, idempotencyKey: randomUUID(),
    });
    expect(JSON.stringify(await call("plane_list_projects", {}))).toContain("Launch");
    expect(JSON.stringify(await call("plane_create_work_item", { projectId: PROJECT, name: "Fix login" }))).toContain("Fix login");

    expect(seen.map(({ method, path }) => `${method} ${path}`)).toContain(`POST /api/v1/workspaces/acme/projects/${PROJECT}/work-items/`);
    expect(seen.every((entry) => entry.key === TOKEN && entry.authorization === undefined)).toBe(true);
  }, 30_000);

  it("reports a wrong workspace at setup", async () => {
    const { company } = await createRunFixture(harness.db);
    await expect(toolAccessService(harness.db).connectGalleryApp(company.id, input({ instanceUrl, workspaceSlug: "other" }), actor))
      .rejects.toThrow(/workspace slug/);
  });

  it("rejects an address with a path and never sends the token", async () => {
    const { company } = await createRunFixture(harness.db);
    await expect(toolAccessService(harness.db).connectGalleryApp(company.id, input({ instanceUrl: `${instanceUrl}/acme`, workspaceSlug: "acme" }), actor))
      .rejects.toMatchObject({ status: 400 });
    expect(seen).toEqual([]);
  });

  it("does not reach a private address from a publicly exposed deployment", async () => {
    const { company } = await createRunFixture(harness.db);
    const service = toolAccessService(harness.db, { deploymentMode: "authenticated", deploymentExposure: "public" });
    await expect(service.connectGalleryApp(company.id, input({ instanceUrl, workspaceSlug: "acme" }), actor)).rejects.toThrow();
    expect(seen).toEqual([]);
  });

  it("connects the MCP server built into a commercial edition at the instance's own domain", async () => {
    const { company } = await createRunFixture(harness.db);
    const requests: Array<{ url: string; authorization: string | null; workspace: string | null }> = [];
    const service = toolAccessService(harness.db, {
      remoteHttpEndpointLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      remoteHttpRequest: async (url, init) => {
        const headers = new Headers(init.headers);
        requests.push({ url, authorization: headers.get("authorization"), workspace: headers.get("x-workspace-slug") });
        const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
        return Response.json({ jsonrpc: "2.0", id: body.id ?? null, result: body.method === "tools/list"
          ? { tools: [{ name: "workitem", inputSchema: { type: "object" } }] }
          : { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "plane", version: "1" } } });
      },
    });
    const connected = await service.connectGalleryApp(company.id, {
      galleryKey: "plane", connectionMethodKey: "mcp-self-hosted", credentialValues, configValues: { host: "plane.example.com", workspaceSlug: "acme" },
    }, actor);
    expect(connected.catalog).toMatchObject([{ toolName: "workitem", isDestructive: true }]);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request).toEqual({ url: "https://plane.example.com/mcp/http/api-key/mcp", authorization: `Bearer ${TOKEN}`, workspace: "acme" });
    }
  });
});
