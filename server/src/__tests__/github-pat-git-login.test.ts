import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectionGrants, createDb, issues, runIdentityContexts, toolConnections } from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { githubCredentialsFixture } from "./helpers/github-credentials-fixture.js";
import { resolveGitHubOperationCredentials } from "../services/github-operation-credentials.js";

const mocks = vi.hoisted(() => ({
  token: { value: "" },
  resolveUserSecretValue: vi.fn(),
  resolveSecretValue: vi.fn(),
  ghFetch: vi.fn(),
}));
vi.mock("../services/secrets.js", () => ({ secretService: () => mocks }));
vi.mock("../services/github-fetch.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/github-fetch.js")>(),
  ghFetch: mocks.ghFetch,
}));

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_GITHUB_CREDENTIAL_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("git and gh login from a GitHub personal access token connection", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "test-github-broker-signing-secret");
    if (!external) database = await startEmbeddedPostgresTestDatabase("paperclip-github-pat-login-");
    db = createDb(external ?? database!.connectionString);
  }, 30_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    vi.unstubAllEnvs();
  }, 60_000);
  beforeEach(() => {
    vi.resetAllMocks();
    // A fresh token per test: accounts are remembered per token for the process.
    mocks.token.value = `test-pat-${randomUUID()}`;
    mocks.resolveUserSecretValue.mockImplementation(async () => ({ value: mocks.token.value }));
    mocks.resolveSecretValue.mockImplementation(async () => mocks.token.value);
    mocks.ghFetch.mockImplementation(async () => Response.json({ id: 4242, login: "octo-person" }));
  });

  const { seed, grant } = githubCredentialsFixture(() => db);
  async function patGrant(input: Awaited<ReturnType<typeof seed>>, dedicated = false, configPath = "credentials.authorization") {
    const created = await grant(input, "A", dedicated);
    await db.update(connectionGrants).set({
      providerTenant: null,
      credentialSecretRefs: [{ secretId: created.secretId, configPath, versionSelector: "latest" }],
    }).where(eq(connectionGrants.id, created.id));
    await db.update(toolConnections).set({ authKind: "api_key" }).where(eq(toolConnections.id, created.connectionId));
    return created;
  }

  it.each([[false, "personal"], [true, "dedicated"]] as const)("gives git and gh the token and its account (dedicated: %s)", async (dedicated, source) => {
    const input = await seed();
    const selected = await patGrant(input, dedicated);
    const result = await resolveGitHubOperationCredentials(db, input);
    expect(result).toMatchObject({ status: "available", source, login: "octo-person", grantId: selected.id });
    expect(result.env).toMatchObject({
      GH_TOKEN: mocks.token.value,
      PAPERCLIP_GIT_TOKEN: mocks.token.value,
      GIT_AUTHOR_EMAIL: "4242+octo-person@users.noreply.github.com",
    });
    const history = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.runId, input.runId));
    expect(JSON.stringify(history)).not.toContain(mocks.token.value);
  });

  it("looks a token's account up once", async () => {
    const input = await seed();
    await patGrant(input);
    await resolveGitHubOperationCredentials(db, input);
    await resolveGitHubOperationCredentials(db, input);
    expect(mocks.ghFetch).toHaveBeenCalledTimes(1);
  });

  it("drops an authorization scheme saved with the token", async () => {
    const input = await seed();
    await patGrant(input);
    mocks.resolveUserSecretValue.mockResolvedValue({ value: `Bearer ${mocks.token.value}\n` });
    expect((await resolveGitHubOperationCredentials(db, input)).env.GH_TOKEN).toBe(mocks.token.value);
  });

  it.each([
    ["GitHub is unreachable", async () => { throw new Error("offline"); }],
    ["GitHub answers with an error", async () => new Response("no", { status: 503 })],
    ["the account is malformed", async () => Response.json({ id: 1, login: "bad login\n" })],
  ])("still hands out the token when %s", async (_case, answer) => {
    const input = await seed();
    await patGrant(input);
    mocks.ghFetch.mockImplementation(answer);
    const result = await resolveGitHubOperationCredentials(db, input);
    expect(result).toMatchObject({ status: "available" });
    expect(result.env.GH_TOKEN).toBe(mocks.token.value);
    expect(result.env).not.toHaveProperty("GIT_AUTHOR_NAME");
  });

  it("does not hand out other credentials, an empty token, or a revoked grant", async () => {
    const appKey = await seed();
    await patGrant(appKey, true, "credentials.privateKey");
    expect(await resolveGitHubOperationCredentials(db, appKey)).toMatchObject({ status: "unavailable", env: {} });

    const empty = await seed();
    await patGrant(empty);
    mocks.resolveUserSecretValue.mockResolvedValue({ value: "Bearer " });
    expect(await resolveGitHubOperationCredentials(db, empty)).toMatchObject({ status: "unavailable", env: {} });

    const revoked = await seed();
    const selected = await patGrant(revoked);
    await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, selected.id));
    expect(await resolveGitHubOperationCredentials(db, revoked)).toMatchObject({ status: "unavailable", env: {} });
    expect(mocks.ghFetch).not.toHaveBeenCalled();
  });

  it("keeps the token from low-trust runs", async () => {
    const input = await seed();
    await patGrant(input);
    await db.update(issues).set({ executionPolicy: { authorizationPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET } } as never })
      .where(eq(issues.id, input.issueId));
    expect(await resolveGitHubOperationCredentials(db, input)).toMatchObject({ status: "unavailable", env: {} });
    expect(mocks.resolveUserSecretValue).not.toHaveBeenCalled();
  });
});
