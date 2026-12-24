import { createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { MatrixClient } from "../../services/chat-channels/matrix/client.js";
import { MatrixCryptoSession } from "../../services/chat-channels/matrix/crypto.js";
import type { MatrixEvent, MatrixSyncResponse } from "../../services/chat-channels/matrix/events.js";
import type { TestHomeserver } from "./homeserver.js";

export type Login = { userId: string; deviceId: string; accessToken: string };

/** Set to run the same scenarios against a real, disposable Synapse. */
const EXTERNAL_URL = process.env.PAPERCLIP_MATRIX_TEST_HOMESERVER_URL;

export const PASSWORD = "test-password";

export function homeserverUrl(server: TestHomeserver): string {
  return EXTERNAL_URL ?? server.url;
}

export async function register(server: TestHomeserver, name: string): Promise<Login> {
  const user = `${name}-${randomUUID().slice(0, 8)}`;
  if (!EXTERNAL_URL) return server.login(user);
  const endpoint = `${EXTERNAL_URL}/_synapse/admin/v1/register`;
  const { nonce } = (await (await fetch(endpoint)).json()) as { nonce: string };
  const mac = createHmac("sha1", process.env.PAPERCLIP_MATRIX_TEST_REGISTRATION_SECRET ?? "")
    .update([nonce, user, PASSWORD, "notadmin"].join("\0"))
    .digest("hex");
  const response = await fetch(endpoint, {
    method: "POST",
    body: JSON.stringify({ nonce, username: user, password: PASSWORD, admin: false, mac }),
  });
  const account = (await response.json()) as { user_id: string; device_id: string; access_token: string };
  if (!response.ok) throw new Error(`Registration failed: ${JSON.stringify(account)}`);
  return { userId: account.user_id, deviceId: account.device_id, accessToken: account.access_token };
}

/** Sign in to the same account again, which creates another device. */
export async function signInAgain(server: TestHomeserver, login: Login): Promise<Login> {
  const user = login.userId.slice(1).split(":")[0]!;
  if (!EXTERNAL_URL) return server.login(user);
  const response = await fetch(`${EXTERNAL_URL}/_matrix/client/v3/login`, {
    method: "POST",
    body: JSON.stringify({ type: "m.login.password", identifier: { type: "m.id.user", user }, password: PASSWORD }),
  });
  const session = (await response.json()) as { user_id: string; device_id: string; access_token: string };
  return { userId: session.user_id, deviceId: session.device_id, accessToken: session.access_token };
}

/** Someone using an ordinary encrypted Matrix client. */
export class TestPerson {
  readonly received: Array<MatrixEvent & { room_id: string }> = [];
  private readonly members = new Map<string, Set<string>>();
  private readonly encrypted = new Set<string>();
  private readonly abort = new AbortController();
  private task: Promise<void> = Promise.resolve();
  private failure: unknown;

  private constructor(
    readonly login: Login,
    readonly client: MatrixClient,
    private readonly crypto: MatrixCryptoSession,
  ) {}

  static async open(url: string, login: Login, directory: string): Promise<TestPerson> {
    const client = new MatrixClient({ homeserverUrl: url, accessToken: login.accessToken, allowPrivateNetwork: true });
    const crypto = await MatrixCryptoSession.open({
      client,
      userId: login.userId,
      deviceId: login.deviceId,
      storePath: path.join(directory, login.deviceId),
      storeKey: "test",
    });
    await crypto.prepareDevice();
    const person = new TestPerson(login, client, crypto);
    person.task = person.run().catch((error: unknown) => {
      if (!person.abort.signal.aborted) person.failure = error;
    });
    return person;
  }

  private async run(): Promise<void> {
    let since: string | undefined;
    const waiting: Array<{ roomId: string; event: MatrixEvent }> = [];
    while (!this.abort.signal.aborted) {
      const sync: MatrixSyncResponse = await this.client.json("GET", "/v3/sync", undefined, {
        query: { since, timeout: since ? "10000" : "0" },
        signal: this.abort.signal,
      });
      await this.crypto.receiveSync(sync);
      for (const [roomId, room] of Object.entries(sync.rooms?.join ?? {})) {
        for (const event of [...(room.state?.events ?? []), ...(room.timeline?.events ?? [])]) {
          this.observe(roomId, event);
          if (event.type === "m.room.encrypted") waiting.push({ roomId, event });
          else this.received.push({ ...event, room_id: roomId });
        }
      }
      for (const entry of waiting.splice(0)) {
        const clear = await this.crypto.decrypt(entry.roomId, entry.event as unknown as Record<string, unknown>);
        if (!clear) waiting.push(entry);
        else {
          const relation = entry.event.content["m.relates_to"];
          this.received.push({
            ...entry.event,
            room_id: entry.roomId,
            type: String(clear.type),
            decrypted: true,
            content: { ...(relation ? { "m.relates_to": relation } : {}), ...(clear.content as Record<string, unknown>) },
          });
        }
      }
      since = sync.next_batch;
    }
  }

  private observe(roomId: string, event: MatrixEvent): void {
    if (event.type === "m.room.encryption") this.encrypted.add(roomId);
    if (event.type !== "m.room.member" || !event.state_key) return;
    const members = this.members.get(roomId) ?? new Set();
    this.members.set(roomId, members);
    if (event.content.membership === "join") members.add(event.state_key);
    else members.delete(event.state_key);
  }

  isJoined(roomId: string, userId: string): boolean {
    if (this.failure) throw this.failure;
    return this.members.get(roomId)?.has(userId) ?? false;
  }

  /** Readable messages other people sent to a room. */
  messages(roomId: string): Array<MatrixEvent & { room_id: string }> {
    if (this.failure) throw this.failure;
    return this.received.filter(
      (event) => event.room_id === roomId && event.type === "m.room.message" && event.sender !== this.login.userId,
    );
  }

  async createRoom(options: {
    name?: string;
    space?: boolean;
    encrypted?: boolean;
    /** Members of this space may join without an invitation. */
    openTo?: string;
    invite?: string[];
    direct?: boolean;
  }): Promise<string> {
    const state = [
      ...(options.encrypted === false
        ? []
        : [{ type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }]),
      ...(options.openTo
        ? [
            {
              type: "m.room.join_rules",
              state_key: "",
              content: { join_rule: "restricted", allow: [{ type: "m.room_membership", room_id: options.openTo }] },
            },
          ]
        : []),
    ];
    const { room_id } = await this.client.json<{ room_id: string }>("POST", "/v3/createRoom", {
      preset: "private_chat",
      ...(options.name ? { name: options.name } : {}),
      ...(options.space ? { creation_content: { type: "m.space" } } : {}),
      ...(options.direct ? { is_direct: true } : {}),
      invite: options.invite ?? [],
      initial_state: state,
    });
    return room_id;
  }

  async setSpaceChild(spaceId: string, roomId: string, listed = true): Promise<void> {
    const via = [this.login.userId.slice(this.login.userId.indexOf(":") + 1)];
    await this.client.json(
      "PUT",
      `/v3/rooms/${encodeURIComponent(spaceId)}/state/m.space.child/${encodeURIComponent(roomId)}`,
      listed ? { via } : {},
    );
  }

  async post(roomId: string, action: string, body: unknown = {}): Promise<void> {
    await this.client.json("POST", `/v3/rooms/${encodeURIComponent(roomId)}/${action}`, body);
  }

  async send(roomId: string, body: string, extra: Record<string, unknown> = {}): Promise<string> {
    return this.sendContent(roomId, { msgtype: "m.text", body, ...extra });
  }

  async sendContent(roomId: string, content: Record<string, unknown>): Promise<string> {
    const encrypted = this.encrypted.has(roomId);
    const payload = encrypted
      ? await this.crypto.encrypt({
          roomId,
          memberIds: [...this.members.get(roomId)!],
          eventType: "m.room.message",
          content,
        })
      : content;
    // Clients keep the relation outside the ciphertext so servers can thread.
    const relation = content["m.relates_to"];
    const { event_id } = await this.client.json<{ event_id: string }>(
      "PUT",
      `/v3/rooms/${encodeURIComponent(roomId)}/send/${encrypted ? "m.room.encrypted" : "m.room.message"}/${randomUUID()}`,
      { ...payload, ...(relation ? { "m.relates_to": relation } : {}) },
    );
    return event_id;
  }

  /** Bypasses encryption, as a homeserver or a broken client could. */
  async sendPlaintext(roomId: string, body: string): Promise<void> {
    await this.client.json("PUT", `/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${randomUUID()}`, {
      msgtype: "m.text",
      body,
    });
  }

  async sendFile(roomId: string, name: string, mimeType: string, data: Buffer): Promise<string> {
    const file = this.crypto.encryptFile(data);
    const url = await this.client.upload(file.data, "application/octet-stream");
    return this.sendContent(roomId, {
      msgtype: "m.file",
      body: name,
      filename: name,
      info: { mimetype: mimeType, size: data.length },
      file: { ...file.info, url },
    });
  }

  async readFile(event: MatrixEvent): Promise<Buffer> {
    const file = event.content.file as Record<string, unknown>;
    return Buffer.from(this.crypto.decryptFile(await this.client.download(String(file.url), 1_000_000), file));
  }

  async close(): Promise<void> {
    this.abort.abort();
    await this.task;
    await this.crypto.close();
  }
}

export const editOf = (eventId: string, body: string) => ({
  "m.new_content": { msgtype: "m.text", body },
  "m.relates_to": { rel_type: "m.replace", event_id: eventId },
});
export const mention = (userId: string) => ({ "m.mentions": { user_ids: [userId] } });
export const inThread = (rootEventId: string) => ({
  "m.relates_to": {
    rel_type: "m.thread",
    event_id: rootEventId,
    is_falling_back: true,
    "m.in_reply_to": { event_id: rootEventId },
  },
});
export const replyTo = (eventId: string) => ({ "m.relates_to": { "m.in_reply_to": { event_id: eventId } } });
