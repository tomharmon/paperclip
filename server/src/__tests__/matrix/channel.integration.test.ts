import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  chatActions,
  chatEndpointLeases,
  chatEndpoints,
  chatMessageLinks,
  chatPublications,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  principalPermissionGrants,
  toolConnections,
} from "@paperclipai/db";
import { chatChannelService, type ChatChannelService } from "../../services/chat-channels.js";
import { ChatSdkRuntime } from "../../services/chat-sdk-runtime.js";
import { resolveChatRunPresentationAuthorizationReason } from "../../services/chat-run-publications.js";
import { RECEIVER_LEASE_KEYS } from "../../services/chat-channels/runtime/receiver-policy.js";
import { matrixEndpointStorePath } from "../../services/chat-channels/matrix/crypto.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { issueService } from "../../services/issues.js";
import type { StorageService } from "../../storage/types.js";
import { startEmbeddedPostgresTestDatabase } from "../helpers/embedded-postgres.js";
import { TestHomeserver } from "./homeserver.js";
import { editOf, homeserverUrl, inThread, mention, PASSWORD, register, replyTo, signInAgain, TestPerson, type Login } from "./person.js";

const WAIT = { timeout: 15_000, interval: 50 };

describe("Matrix channel", () => {
  const server = new TestHomeserver();
  const services: ChatChannelService[] = [];
  const people: TestPerson[] = [];
  const previousEnv = { home: process.env.PAPERCLIP_HOME, key: process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE };
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "matrix-channel-"));
    process.env.PAPERCLIP_HOME = directory;
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(directory, "master.key");
    database = await startEmbeddedPostgresTestDatabase("paperclip-matrix-");
    db = createDb(database.connectionString);
    await server.start();
  });
  afterEach(async () => {
    server.intercept = null;
    await Promise.all(services.splice(0).map((service) => service.shutdown()));
    await Promise.all(people.splice(0).map((person) => person.close()));
    await db.update(chatEndpoints).set({ status: "archived" });
  });
  afterAll(async () => {
    await server.stop();
    await db.$client.end({ timeout: 1 });
    await database.cleanup();
    await rm(directory, { recursive: true, force: true });
    for (const [name, value] of [
      ["PAPERCLIP_HOME", previousEnv.home],
      ["PAPERCLIP_SECRETS_MASTER_KEY_FILE", previousEnv.key],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  async function person(name: string): Promise<TestPerson> {
    const opened = await TestPerson.open(homeserverUrl(server), await register(server, name), path.join(directory, "people"));
    people.push(opened);
    return opened;
  }

  async function createCompany() {
    const companyId = randomUUID(), agentId = randomUUID(), userId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Matrix test",
      issuePrefix: `M${companyId.replaceAll("-", "").slice(0, 7).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Ada", role: "engineer", status: "idle",
      adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(authUsers).values({
      id: userId, name: "Operator", email: `${userId}@example.com`, emailVerified: true,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "operator",
    });
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "user", principalId: userId,
      permissionKey: "tools:manage_connections", grantedByUserId: userId,
    });
    return { companyId, agentId, userId };
  }

  function startService() {
    const objects = new Map<string, Buffer>();
    const storage: StorageService = {
      provider: "local_disk",
      putFile: async (input) => {
        const objectKey = `${input.namespace}/${randomUUID()}`;
        if (!Buffer.isBuffer(input.body)) throw new Error("Expected a buffered attachment body");
        objects.set(objectKey, input.body);
        return {
          provider: "local_disk", objectKey, contentType: input.contentType, byteSize: input.body.length,
          sha256: createHash("sha256").update(input.body).digest("hex"), originalFilename: input.originalFilename,
        };
      },
      getObject: async (_company, key) => ({ stream: Readable.from([objects.get(key)!]), contentLength: objects.get(key)!.length }),
      headObject: async (_company, key) => ({ exists: objects.has(key) }),
      deleteObject: async (_company, key) => void objects.delete(key),
    };
    const wakeup = vi.fn(async (assignedAgentId: string, options: any) => {
      const request = options.durableChatRequest;
      if (request)
        await db.transaction(async (tx) => {
          await request.authorize(tx);
          await tx.insert(agentWakeupRequests).values({
            id: request.id, companyId: request.companyId, agentId: assignedAgentId, source: options.source,
            triggerDetail: options.triggerDetail, reason: options.reason, payload: options.payload,
            requestedByActorType: options.requestedByActorType, requestedByActorId: options.requestedByActorId,
            idempotencyKey: request.idempotencyKey, requestedAt: request.requestedAt, status: "queued",
          }).onConflictDoNothing();
        });
      return { accepted: true };
    });
    const service = chatChannelService(db, {
      runtime: new ChatSdkRuntime(),
      publicBaseUrl: "https://paperclip.example",
      allowPrivateProviderHosts: true,
      heartbeat: { wakeup },
      storage,
    } as NonNullable<Parameters<typeof chatChannelService>[1]>);
    services.push(service);
    return { service, wakeup, storage };
  }

  /** Connect a bot and link one person who messaged it directly. */
  async function setup() {
    const company = await createCompany();
    let { service, wakeup, storage } = startService();
    const [bot, alice] = await Promise.all([register(server, "ada"), person("alice")]);
    const { id: endpointId } = await service.create(
      company.companyId, { provider: "matrix", assignedAgentId: company.agentId }, company.userId,
    );
    await service.configure(
      endpointId,
      { action: "configure", credentials: { homeserverUrl: homeserverUrl(server), accessToken: bot.accessToken } },
      company.userId,
    );
    const direct = await alice.createRoom({ invite: [bot.userId], direct: true });
    await expect.poll(() => alice.isJoined(direct, bot.userId), WAIT).toBe(true);
    await alice.send(direct, "hello");
    const known = async () => (await service.listPrincipals(endpointId)).find((entry) => entry.externalDetail === alice.login.userId);
    await expect.poll(known, WAIT).toBeDefined();
    expect(await service.listConversations(endpointId)).toHaveLength(0);
    const link = async (principalId: string, userId: string) => {
      const { confirmationUrl } = await service.createLinkIntent(endpointId, principalId, 1800, null);
      await service.confirmIdentityLink(new URL(confirmationUrl).searchParams.get("token")!, userId, null);
    };
    await link((await known())!.principalId, company.userId);
    await service.finishSlackSetup(endpointId, company.userId, null as never);
    expect((await service.get(endpointId)).status).toBe("active");

    const conversations = () => service.listConversations(endpointId);
    const comments = async (issueId: string) =>
      (await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).map((comment) => comment.body);
    const reply = async (issueId: string, body: string) => {
      const [source] = await db.select().from(chatMessageLinks)
        .where(and(eq(chatMessageLinks.endpointId, endpointId), eq(chatMessageLinks.direction, "inbound")))
        .orderBy(desc(chatMessageLinks.createdAt)).limit(1);
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId: company.companyId, agentId: company.agentId, status: "succeeded",
        contextSnapshot: { issueId, source: "chat:matrix", wakeCommentId: source!.commentId, wakeCommentIds: [source!.commentId] },
      });
      const authorizationReason = await resolveChatRunPresentationAuthorizationReason(db, { companyId: company.companyId, issueId, runId });
      await issueService(db).addComment(issueId, body, { agentId: company.agentId, runId }, { authorType: "agent", authorizationReason });
      await service.processPendingPublications();
    };
    return {
      ...company, endpointId, bot, alice, direct, conversations, comments, reply, wakeup,
      get service() { return service; },
      get storage() { return storage; },
      restart: async () => {
        await service.shutdown();
        ({ service, wakeup, storage } = startService());
        await service.reconcileProviderRuntimes();
      },
      rooms: async () =>
        Object.fromEntries((await service.listResources(endpointId)).map((room) => [room.label, room])),
    };
  }

  it("joins every room of an encrypted space and works in its threads", async () => {
    const t = await setup();
    const { alice, bot } = t;
    const space = await alice.createRoom({ name: "Company", space: true });
    const general = await alice.createRoom({ name: "General", openTo: space });
    const priv = await alice.createRoom({ name: "Private" });
    await alice.setSpaceChild(space, general);
    await alice.setSpaceChild(space, priv);
    const town = await alice.createRoom({ name: "Town", encrypted: false, openTo: space });
    await alice.setSpaceChild(space, town);
    await alice.send(town, "Ada: a request from before you joined", mention(bot.userId));
    await alice.post(space, "invite", { user_id: bot.userId });
    await expect.poll(async () => (await t.rooms()).General, WAIT).toMatchObject({ availability: "available", enabled: true });
    await expect.poll(async () => Object.values(await t.rooms()).filter((room) => room.providerResourceId === priv), WAIT)
      .toMatchObject([{ availability: "unavailable", enabled: true, detail: "Invite the bot to this room to connect it" }]);

    await expect.poll(async () => (await t.rooms()).Town?.availability, WAIT).toBe("available");

    // Conversation between people is not work for the agent.
    await expect.poll(() => alice.isJoined(general, bot.userId), WAIT).toBe(true);
    await alice.send(general, "Lunch?");
    const root = await alice.send(general, "Ada: summarize the plan", mention(bot.userId));
    await expect.poll(t.conversations, WAIT).toHaveLength(1);
    const [conversation] = await t.conversations();
    expect(conversation).toMatchObject({ isDirectMessage: false });
    expect(await t.comments(conversation!.issueId)).not.toContain("Lunch?");

    await t.reply(conversation!.issueId, "The plan is **ready**.");
    const answer = () => alice.messages(general).find((event) => String(event.content.body).includes("The plan is"));
    await expect.poll(answer, WAIT).toMatchObject({
      sender: bot.userId, decrypted: true,
      content: { "m.relates_to": { rel_type: "m.thread", event_id: root } },
    });
    expect(answer()!.content.formatted_body).toContain("<strong>ready</strong>");

    // The 👀 receipt goes away once the agent has answered.
    await expect.poll(() => alice.received.some((event) => event.type === "m.reaction" && event.sender === bot.userId), WAIT).toBe(true);
    await expect.poll(() => alice.received.some((event) => event.type === "m.room.redaction" && event.sender === bot.userId), WAIT).toBe(true);

    await alice.send(general, "Make it shorter", inThread(root));
    await expect.poll(async () => (await t.comments(conversation!.issueId)).join("\n"), WAIT).toContain("Make it shorter");
    expect(await t.conversations()).toHaveLength(1);

    // Rooms added later, an accepted invitation, and removal from the space.
    const later = await alice.createRoom({ name: "Later", openTo: space });
    await alice.setSpaceChild(space, later);
    await alice.post(priv, "invite", { user_id: bot.userId });
    await expect.poll(async () => (await t.rooms()).Later?.availability, WAIT).toBe("available");
    await expect.poll(async () => (await t.rooms()).Private?.availability, WAIT).toBe("available");
    await alice.setSpaceChild(space, general, false);
    await expect.poll(async () => (await t.rooms()).General?.availability, WAIT).toBe("unavailable");
    await expect.poll(() => alice.isJoined(general, bot.userId), WAIT).toBe(false);

    await alice.post(space, "kick", { user_id: bot.userId });
    await expect.poll(async () => (await t.rooms()).Later?.availability, WAIT).toBe("unavailable");
  }, 60_000);

  it("lets only linked people answer questions", async () => {
    const t = await setup();
    const { alice, bot, direct } = t;
    await alice.send(direct, "Plan the launch");
    await expect.poll(t.conversations, WAIT).toHaveLength(1);
    const { issueId } = (await t.conversations())[0]!;
    const interactions = issueThreadInteractionService(db);
    const ask = async (input: Record<string, unknown>) => {
      const created = await interactions.create({ id: issueId, companyId: t.companyId }, input as never, { agentId: t.agentId });
      await t.service.processPendingPublications();
      return async () => (await interactions.listForIssue(issueId)).find((item) => item.id === created.id)!;
    };
    const prompt = (textValue: string) => alice.messages(direct).find((event) => String(event.content.body).includes(textValue));
    const question = await ask({
      kind: "ask_user_questions",
      continuationPolicy: "none",
      payload: {
        version: 1,
        questions: [
          {
            id: "when", prompt: "Launch when?", selectionMode: "single", required: true, allowOther: false,
            options: [{ id: "mon", label: "Monday" }, { id: "tue", label: "Tuesday" }],
          },
        ],
      },
    });
    await expect.poll(() => prompt("Launch when?"), WAIT).toBeDefined();
    expect(String(prompt("Launch when?")!.content.body)).toContain("2. Tuesday");
    await alice.send(direct, "7");
    await expect.poll(() => prompt("Choose a number from 1 to 2"), WAIT).toBeDefined();
    expect((await question()).status).toBe("pending");
    await alice.send(direct, "2");
    await expect.poll(async () => (await question()).status, WAIT).toBe("answered");
    expect((await question()).result).toMatchObject({ answers: [{ questionId: "when", optionIds: ["tue"] }] });
    expect(await t.comments(issueId)).not.toContain("2");

    const approval = await ask({
      kind: "request_confirmation",
      continuationPolicy: "none",
      payload: { version: 1, prompt: "Send the announcement?", rejectRequiresReason: true },
    });
    await expect.poll(() => prompt("Send the announcement?"), WAIT).toBeDefined();
    // A third person makes this a shared room, and they are not linked.
    const mallory = await person("mallory");
    await alice.post(direct, "invite", { user_id: mallory.login.userId });
    await mallory.client.json("POST", `/v3/join/${encodeURIComponent(direct)}`, {});
    await expect.poll(() => mallory.isJoined(direct, bot.userId), WAIT).toBe(true);
    await expect.poll(() => alice.isJoined(direct, mallory.login.userId), WAIT).toBe(true);
    await mallory.send(direct, "1", replyTo(prompt("Send the announcement?")!.event_id));
    await alice.send(direct, "2", replyTo(prompt("Send the announcement?")!.event_id));
    await expect.poll(() => prompt("A reason is needed"), WAIT).toBeDefined();
    expect((await approval()).status).toBe("pending");
    await alice.send(direct, "2 wrong date", replyTo(prompt("Send the announcement?")!.event_id));
    await expect.poll(async () => (await approval()).status, WAIT).toBe("rejected");
    expect((await approval()).result).toMatchObject({ reason: "wrong date" });
  }, 60_000);

  it("carries encrypted files both ways and survives a restart without repeating messages", async () => {
    const t = await setup();
    const { alice, direct } = t;
    await alice.sendFile(direct, "notes.txt", "text/plain", Buffer.from("secret notes"));
    await expect.poll(t.conversations, WAIT).toHaveLength(1);
    const { id: conversationId, issueId } = (await t.conversations())[0]!;
    await expect.poll(() => db.select().from(issueAttachments).where(eq(issueAttachments.issueId, issueId)), WAIT).toHaveLength(1);

    // A board send and the wakeup of the message before it lock the task and the
    // conversation in opposite order, so let the wakeup settle first.
    await expect.poll(async () =>
      (await db.select({ status: chatActions.status }).from(chatActions)
        .where(and(eq(chatActions.endpointId, t.endpointId), eq(chatActions.kind, "inbound_wakeup")))).map((action) => action.status), WAIT)
      .toEqual(["processed"]);
    const report = Buffer.from("secret report");
    const stored = await t.storage.putFile({
      companyId: t.companyId, namespace: `issues/${issueId}`, originalFilename: "report.csv", contentType: "text/csv", body: report,
    });
    const attachment = await issueService(db).createAttachment({ ...stored, issueId, createdByUserId: t.userId });
    await t.service.publishBoardMessage(t.endpointId, conversationId, "Here it is", "matrix-file-1", t.userId, [attachment.id]);
    await t.service.processPendingPublications();
    const file = () => alice.messages(direct).find((event) => event.content.msgtype === "m.file");
    await expect.poll(file, WAIT).toMatchObject({ decrypted: true, content: { filename: "report.csv", info: { mimetype: "text/csv" } } });
    expect(await alice.readFile(file()!)).toEqual(report);

    await t.service.shutdown();
    await alice.send(direct, "sent while down");
    await t.restart();
    await expect.poll(() => t.comments(issueId), WAIT).toContain("sent while down");
    await t.restart();
    await alice.send(direct, "after restart");
    await expect.poll(() => t.comments(issueId), WAIT).toContain("after restart");
    expect((await t.comments(issueId)).filter((body) => body === "sent while down")).toHaveLength(1);
    if (!process.env.PAPERCLIP_MATRIX_TEST_HOMESERVER_URL)
      expect(JSON.stringify(server.events)).not.toMatch(/secret notes|secret report|sent while down/);
  }, 60_000);

  it("follows edits and ignores unencrypted messages in an encrypted room", async () => {
    const t = await setup();
    const { alice, direct } = t;
    const sent = await alice.send(direct, "Book a table for two");
    await expect.poll(t.conversations, WAIT).toHaveLength(1);
    const { issueId } = (await t.conversations())[0]!;
    await alice.sendPlaintext(direct, "forged request");
    await alice.send(direct, "* Book a table for four", editOf(sent, "Book a table for four"));
    await alice.send(direct, "Thanks");
    await expect.poll(async () => (await t.comments(issueId)).join("\n"), WAIT).toContain("Thanks");
    const comments = (await t.comments(issueId)).join("\n");
    expect(comments).toContain("Book a table for four");
    expect(comments).not.toContain("forged request");
  }, 60_000);

  // These need faults that only the in-process homeserver can produce.
  it.skipIf(process.env.PAPERCLIP_MATRIX_TEST_HOMESERVER_URL)("keeps chatting while joins are rate limited and reports a revoked token", async () => {
    const t = await setup();
    const { alice, bot, direct } = t;
    let limited = 0;
    server.intercept = (_method, requestPath) =>
      requestPath.includes("/join/") && limited > 0 && limited-- > 0
        ? { status: 429, errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1_000 }
        : null;
    const space = await alice.createRoom({ name: "Company", space: true, invite: [bot.userId] });
    await expect.poll(() => alice.isJoined(space, bot.userId), WAIT).toBe(true);
    const general = await alice.createRoom({ name: "General", openTo: space });
    limited = 3;
    await alice.setSpaceChild(space, general);
    await expect.poll(() => limited, WAIT).toBeLessThan(3);
    await alice.send(direct, "Still there?");
    await expect.poll(t.conversations, WAIT).toHaveLength(1);
    await expect.poll(async () => (await t.rooms()).General?.availability, WAIT).toBe("available");
    expect(limited).toBeLessThanOrEqual(0);

    server.revoke(bot.accessToken);
    await expect.poll(async () => (await t.service.get(t.endpointId)).status, WAIT).toBe("attention");
    expect((await t.service.get(t.endpointId)).healthMessage).toContain("Reconnect it with a new token");
  }, 60_000);

  it("skips messages sent while paused", async () => {
    const t = await setup();
    const { alice, direct } = t;
    await alice.send(direct, "before pause");
    await expect.poll(t.conversations, WAIT).toHaveLength(1);
    const { issueId } = (await t.conversations())[0]!;
    await t.service.configure(t.endpointId, { action: "pause" }, t.userId);
    await alice.send(direct, "during pause");
    await t.service.configure(t.endpointId, { action: "resume" }, t.userId);
    await t.service.reconcileProviderRuntimes();
    await expect.poll(async () => {
      await alice.send(direct, "after resume");
      return t.comments(issueId);
    }, { ...WAIT, interval: 1_000 }).toContain("after resume");
    expect(await t.comments(issueId)).not.toContain("during pause");
  }, 60_000);

  it("leaves replies queued while another server owns the connection", async () => {
    const t = await setup();
    await t.alice.send(t.direct, "Work on this");
    await expect.poll(t.conversations, WAIT).toHaveLength(1);
    const { issueId } = (await t.conversations())[0]!;
    await t.service.shutdown();
    await db.insert(chatEndpointLeases).values({
      companyId: t.companyId, endpointId: t.endpointId, leaseKey: RECEIVER_LEASE_KEYS.matrix,
      token: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
    }).onConflictDoUpdate({
      target: [chatEndpointLeases.endpointId, chatEndpointLeases.leaseKey],
      set: { token: randomUUID(), expiresAt: new Date(Date.now() + 60_000) },
    });
    const standby = startService().service;
    await t.reply(issueId, "Queued reply");
    await standby.processPendingPublications();
    const queued = await db.select().from(chatPublications).where(eq(chatPublications.endpointId, t.endpointId));
    expect(queued.filter((row) => row.state === "retry")).toMatchObject([{ attempts: 0, providerMessageId: null }]);
  }, 60_000);

  it("explains credentials it cannot use and removes local keys", async () => {
    const company = await createCompany();
    const { service } = startService();
    const bot = await register(server, "ada");
    const { id } = await service.create(company.companyId, { provider: "matrix", assignedAgentId: company.agentId }, company.userId);
    const connect = (login: Login, extra: Record<string, string> = {}) =>
      service.configure(
        id,
        { action: "configure", credentials: { homeserverUrl: homeserverUrl(server), accessToken: login.accessToken, ...extra } },
        company.userId,
      );
    await expect(connect({ ...bot, accessToken: "wrong" })).rejects.toThrow("did not accept this access token");
    // Element, or any other app, already published keys for this session.
    const inUse = await person("in-use");
    await expect(connect(inUse.login)).rejects.toThrow("another Matrix app");
    // An account that already has encryption set up needs its password once.
    const second = await signInAgain(server, inUse.login);
    await expect(connect(second)).rejects.toMatchObject({ details: { code: "chat_matrix_password_required" } });
    await connect(bot);
    const keys = matrixEndpointStorePath({ companyId: company.companyId, endpointId: id });
    expect(existsSync(keys)).toBe(true);
    await service.configure(id, { action: "remove" }, company.userId);
    expect(existsSync(keys)).toBe(false);

    const next = await service.create(company.companyId, { provider: "matrix", assignedAgentId: company.agentId }, company.userId);
    const connectSecond = (password: string) =>
      service.configure(
        next.id,
        { action: "configure", credentials: { homeserverUrl: homeserverUrl(server), accessToken: second.accessToken, password } },
        company.userId,
      );
    await expect(connectSecond("wrong")).rejects.toMatchObject({ details: { code: "chat_matrix_password_required" } });
    await connectSecond(PASSWORD);
    const [connection] = await db.select({ refs: toolConnections.credentialSecretRefs }).from(toolConnections)
      .innerJoin(chatEndpoints, eq(chatEndpoints.connectionId, toolConnections.id)).where(eq(chatEndpoints.id, next.id));
    expect(connection!.refs.map((ref) => ref.configPath).sort()).toEqual(
      ["credentials.accessToken", "credentials.deviceId", "credentials.homeserverUrl", "credentials.storeKey"],
    );
  }, 60_000);
});
