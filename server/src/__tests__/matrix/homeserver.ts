import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";

type Json = Record<string, any>;
type StoredEvent = {
  event_id: string;
  room_id: string;
  type: string;
  sender: string;
  origin_server_ts: number;
  content: Json;
  state_key?: string;
  redacts?: string;
  position: number;
};
type Device = { userId: string; deviceId: string; oneTimeKeys: Map<string, Json>; keys?: Json; fallback?: Json; toDevice: { position: number; event: Json }[] };

class MatrixError extends Error {
  constructor(readonly status: number, readonly errcode: string, message: string, readonly extra: Json = {}) {
    super(message);
  }
}

const SERVER = "test.example";

/**
 * A single-server Matrix homeserver with just the endpoints the connector and a
 * test client use. It stores exactly what clients send, so encrypted messages
 * stay ciphertext here.
 */
export class TestHomeserver {
  readonly events: StoredEvent[] = [];
  private server: Server | null = null;
  private position = 1;
  private readonly tokens = new Map<string, Device>();
  private readonly signingKeys = new Map<string, Json>();
  private readonly deviceChanges: { position: number; userId: string }[] = [];
  private readonly media = new Map<string, Buffer>();
  private readonly transactions = new Map<string, string>();
  private readonly waiting = new Set<() => void>();
  /** Requests answered with an error instead of being handled. */
  intercept: ((method: string, path: string) => Json | null) | null = null;

  get url(): string {
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      void this.handle(request).then(
        (body) => {
          response.statusCode = 200;
          if (Buffer.isBuffer(body)) return void response.end(body);
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(body));
        },
        (error: unknown) => {
          const known = error instanceof MatrixError ? error : new MatrixError(500, "M_UNKNOWN", String(error));
          response.statusCode = known.status;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ errcode: known.errcode, error: known.message, ...known.extra }));
        },
      );
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  login(name: string) {
    const token = randomUUID();
    const device: Device = {
      userId: `@${name}:${SERVER}`,
      deviceId: randomBytes(5).toString("hex").toUpperCase(),
      oneTimeKeys: new Map(),
      toDevice: [],
    };
    this.tokens.set(token, device);
    return { userId: device.userId, deviceId: device.deviceId, accessToken: token };
  }

  revoke(accessToken: string): void {
    this.tokens.delete(accessToken);
    this.wake();
  }

  private wake(): void {
    for (const resume of this.waiting) resume();
  }

  private append(input: Omit<StoredEvent, "event_id" | "origin_server_ts" | "position">): StoredEvent {
    const event = { ...input, event_id: `$${randomUUID()}`, origin_server_ts: Date.now(), position: ++this.position };
    this.events.push(event);
    this.wake();
    return event;
  }

  private state(roomId: string, before = Infinity): Map<string, StoredEvent> {
    const state = new Map<string, StoredEvent>();
    for (const event of this.events)
      if (event.room_id === roomId && event.state_key !== undefined && event.position <= before)
        state.set(`${event.type}|${event.state_key}`, event);
    return state;
  }

  private membership(roomId: string, userId: string): string | undefined {
    return this.state(roomId).get(`m.room.member|${userId}`)?.content.membership;
  }

  private member(roomId: string, sender: string, userId: string, membership: string, extra: Json = {}) {
    return this.append({ room_id: roomId, type: "m.room.member", sender, state_key: userId, content: { membership, ...extra } });
  }

  private requireJoined(roomId: string, userId: string): void {
    if (this.membership(roomId, userId) !== "join") throw new MatrixError(403, "M_FORBIDDEN", "You are not in this room");
  }

  private async handle(request: IncomingMessage): Promise<Json | Buffer> {
    const url = new URL(request.url!, "http://localhost");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const method = request.method!;
    const failure = this.intercept?.(method, url.pathname);
    if (failure) throw new MatrixError(failure.status, failure.errcode, "Intercepted", failure);
    const token = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const device = this.tokens.get(token);
    if (!device) throw new MatrixError(401, "M_UNKNOWN_TOKEN", "Unknown access token");
    const path = url.pathname.split("/").slice(2).map(decodeURIComponent);
    const area = path.slice(2);
    const { userId } = device;
    if (path[0] === "media" && area[0] === "upload") {
      const id = randomUUID();
      this.media.set(id, raw);
      return { content_uri: `mxc://${SERVER}/${id}` };
    }
    if (area[0] === "media" && area[1] === "download") return this.media.get(area[3]!)!;
    const body: Json = raw.length ? JSON.parse(raw.toString("utf8")) : {};
    switch (area[0]) {
      case "account":
        return { user_id: userId, device_id: device.deviceId };
      case "sync":
        return this.sync(device, url.searchParams);
      case "keys":
        return this.keys(device, area.slice(1).join("/"), body);
      case "sendToDevice":
        for (const [target, devices] of Object.entries(body.messages as Record<string, Json>))
          for (const [deviceId, content] of Object.entries(devices))
            for (const candidate of this.tokens.values())
              if (candidate.userId === target && (deviceId === "*" || candidate.deviceId === deviceId))
                candidate.toDevice.push({ position: ++this.position, event: { type: area[1], sender: userId, content } });
        this.wake();
        return {};
      case "joined_rooms":
        return { joined_rooms: this.roomsOf(userId, "join") };
      case "createRoom":
        return this.createRoom(userId, body);
      case "join":
        return this.join(userId, area[1]!);
      case "profile":
        return { displayname: area[1]!.slice(1).split(":")[0] };
      case "room_summary":
        return { name: this.state(area[1]!).get("m.room.name|")?.content.name };
      case "rooms":
        return this.room(userId, method, area[1]!, area.slice(2), body, url.searchParams);
      default:
        throw new MatrixError(404, "M_UNRECOGNIZED", url.pathname);
    }
  }

  private roomsOf(userId: string, membership: string): string[] {
    return [...new Set(this.events.map((event) => event.room_id))].filter((id) => this.membership(id, userId) === membership);
  }

  private createRoom(userId: string, body: Json): Json {
    const roomId = `!${randomUUID()}:${SERVER}`;
    const put = (type: string, content: Json, state_key = "") =>
      this.append({ room_id: roomId, type, sender: userId, content, state_key });
    put("m.room.create", { ...body.creation_content, room_version: "11" });
    this.member(roomId, userId, userId, "join");
    put("m.room.join_rules", { join_rule: "invite" });
    if (body.name) put("m.room.name", { name: body.name });
    for (const event of body.initial_state ?? []) put(event.type, event.content, event.state_key);
    for (const invitee of body.invite ?? [])
      this.member(roomId, userId, invitee, "invite", body.is_direct ? { is_direct: true } : {});
    return { room_id: roomId };
  }

  private join(userId: string, roomId: string): Json {
    const state = this.state(roomId);
    if (state.size === 0) throw new MatrixError(404, "M_NOT_FOUND", "No such room");
    const current = this.membership(roomId, userId);
    if (current === "join") return { room_id: roomId };
    const rules = state.get("m.room.join_rules|")?.content ?? {};
    const viaSpace =
      rules.join_rule === "restricted" && (rules.allow as Json[]).some((rule) => this.membership(rule.room_id, userId) === "join");
    if (current !== "invite" && rules.join_rule !== "public" && !viaSpace)
      throw new MatrixError(403, "M_FORBIDDEN", "You are not invited to this room.");
    this.member(roomId, userId, userId, "join");
    return { room_id: roomId };
  }

  private room(userId: string, method: string, roomId: string, area: string[], body: Json, query: URLSearchParams): Json {
    const [action] = area;
    if (action === "leave" || action === "invite" || action === "kick") {
      if (action === "leave" && this.membership(roomId, userId) === undefined)
        throw new MatrixError(403, "M_FORBIDDEN", "You are not in this room");
      if (action !== "leave") this.requireJoined(roomId, userId);
      this.member(roomId, userId, action === "leave" ? userId : body.user_id, action === "invite" ? "invite" : "leave");
      return {};
    }
    this.requireJoined(roomId, userId);
    if (action === "state" && method === "GET") return [...this.state(roomId).values()] as unknown as Json;
    if (action === "state")
      return { event_id: this.append({ room_id: roomId, type: area[1]!, sender: userId, state_key: area[2] ?? "", content: body }).event_id };
    if (action === "typing") return {};
    if (action === "send" || action === "redact") {
      const key = `${userId}|${roomId}|${area[2]}`;
      const existing = this.transactions.get(key);
      if (existing) return { event_id: existing };
      const event =
        action === "send"
          ? this.append({ room_id: roomId, type: area[1]!, sender: userId, content: body })
          : this.append({ room_id: roomId, type: "m.room.redaction", sender: userId, content: { redacts: area[1] }, redacts: area[1] });
      this.transactions.set(key, event.event_id);
      if (action === "redact") {
        const target = this.events.find((candidate) => candidate.event_id === area[1]);
        // Servers keep only the relation of a redacted message in this test.
        if (target) target.content = target.content["m.relates_to"] ? { "m.relates_to": target.content["m.relates_to"] } : {};
      }
      return { event_id: event.event_id };
    }
    if (action === "event") {
      const event = this.events.find((candidate) => candidate.event_id === area[1] && candidate.room_id === roomId);
      if (!event) throw new MatrixError(404, "M_NOT_FOUND", "No such event");
      return event;
    }
    if (action === "messages" || action === "relations") {
      const from = query.get("from") ? Number(query.get("from")) : Infinity;
      const to = query.get("to") ? Number(query.get("to")) : 0;
      const chunk = this.events
        .filter(
          (event) =>
            event.room_id === roomId && event.position < from && event.position > to &&
            (action === "messages" || event.content["m.relates_to"]?.event_id === area[1]),
        )
        .reverse()
        .slice(0, Number(query.get("limit") ?? 10));
      return { chunk, ...(chunk.length ? { end: String(chunk.at(-1)!.position) } : {}) };
    }
    throw new MatrixError(404, "M_UNRECOGNIZED", area.join("/"));
  }

  private keys(device: Device, action: string, body: Json): Json {
    const { userId } = device;
    if (action === "upload") {
      if (body.device_keys) {
        device.keys = body.device_keys;
        this.changed(userId);
      }
      for (const [id, key] of Object.entries(body.one_time_keys ?? {})) device.oneTimeKeys.set(id, key as Json);
      if (body.fallback_keys) device.fallback = body.fallback_keys;
      return { one_time_key_counts: { signed_curve25519: device.oneTimeKeys.size } };
    }
    if (action === "query") {
      const users = Object.keys(body.device_keys);
      const signing = (name: string) =>
        Object.fromEntries(users.flatMap((id) => (this.signingKeys.get(id)?.[name] ? [[id, this.signingKeys.get(id)![name]]] : [])));
      return {
        device_keys: Object.fromEntries(
          users.map((id) => [
            id,
            Object.fromEntries(
              [...this.tokens.values()].filter((entry) => entry.userId === id && entry.keys).map((entry) => [entry.deviceId, entry.keys]),
            ),
          ]),
        ),
        master_keys: signing("master_key"),
        self_signing_keys: signing("self_signing_key"),
        user_signing_keys: signing("user_signing_key"),
        failures: {},
      };
    }
    if (action === "claim") {
      const claimed: Json = {};
      for (const [id, devices] of Object.entries(body.one_time_keys as Record<string, Json>))
        for (const deviceId of Object.keys(devices)) {
          const target = [...this.tokens.values()].find((entry) => entry.userId === id && entry.deviceId === deviceId);
          const [key] = target?.oneTimeKeys.entries() ?? [];
          if (key) target!.oneTimeKeys.delete(key[0]);
          const found = key ? { [key[0]]: key[1] } : target?.fallback;
          if (found) (claimed[id] ??= {})[deviceId] = found;
        }
      return { one_time_keys: claimed, failures: {} };
    }
    if (action === "device_signing/upload") {
      if (this.signingKeys.has(userId) && body.auth?.password !== "test-password")
        throw new MatrixError(body.auth ? 403 : 401, "M_FORBIDDEN", "Authentication required", { session: "auth-session", flows: [] });
      this.signingKeys.set(userId, body);
      this.changed(userId);
      return {};
    }
    if (action === "signatures/upload") {
      for (const [id, signed] of Object.entries(body as Record<string, Json>))
        for (const [key, value] of Object.entries(signed))
          for (const target of this.tokens.values())
            if (target.userId === id && target.deviceId === key && target.keys)
              target.keys = { ...target.keys, signatures: { [id]: { ...target.keys.signatures?.[id], ...(value as Json).signatures[id] } } };
      this.changed(userId);
      return { failures: {} };
    }
    throw new MatrixError(404, "M_UNRECOGNIZED", action);
  }

  private changed(userId: string): void {
    this.deviceChanges.push({ position: ++this.position, userId });
    this.wake();
  }

  private async sync(device: Device, query: URLSearchParams): Promise<Json> {
    const since = query.get("since") ? Number(query.get("since")) : null;
    const deadline = Date.now() + Number(query.get("timeout") ?? 0);
    const limit = JSON.parse(query.get("filter") ?? "{}").room?.timeline?.limit ?? 10;
    for (;;) {
      const result = this.collect(device, since, limit);
      if (![...this.tokens.values()].includes(device)) throw new MatrixError(401, "M_UNKNOWN_TOKEN", "Unknown access token");
      const remaining = deadline - Date.now();
      if (since === null || result.changed || remaining <= 0) return result.body;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          this.waiting.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, remaining);
        this.waiting.add(finish);
      });
    }
  }

  private collect(device: Device, since: number | null, limit: number): { changed: boolean; body: Json } {
    const { userId } = device;
    device.toDevice = device.toDevice.filter((entry) => since === null || entry.position > since);
    const join: Json = {}, invite: Json = {}, leave: Json = {};
    for (const roomId of new Set(this.events.map((event) => event.room_id))) {
      const membership = this.membership(roomId, userId);
      const fresh = this.events.filter((event) => event.room_id === roomId && event.position > (since ?? 0));
      if (fresh.length === 0) continue;
      if (membership === "invite" && fresh.some((event) => event.state_key === userId))
        invite[roomId] = { invite_state: { events: [...this.state(roomId).values()] } };
      else if (membership === "leave" && since !== null && fresh.some((event) => event.state_key === userId)) leave[roomId] = {};
      else if (membership === "join") {
        const joinedNow = since === null || this.state(roomId, since).get(`m.room.member|${userId}`)?.content.membership !== "join";
        const candidates = joinedNow ? this.events.filter((event) => event.room_id === roomId) : fresh;
        const timeline = candidates.slice(-limit);
        const start = timeline[0]!.position;
        join[roomId] = {
          state: {
            events: [...this.state(roomId, start - 1).values()].filter((event) => joinedNow || event.position > since!),
          },
          timeline: { events: timeline, limited: candidates.length > timeline.length || joinedNow, prev_batch: String(start) },
        };
      }
    }
    const changedUsers = [...new Set(this.deviceChanges.filter((entry) => entry.position > (since ?? 0)).map((entry) => entry.userId))];
    return {
      changed: [join, invite, leave].some((rooms) => Object.keys(rooms).length > 0) || device.toDevice.length > 0 || changedUsers.length > 0,
      body: {
        next_batch: String(this.position),
        rooms: { join, invite, leave },
        to_device: { events: device.toDevice.map((entry) => entry.event) },
        device_lists: { changed: changedUsers, left: [] },
        device_one_time_keys_count: { signed_curve25519: device.oneTimeKeys.size },
        device_unused_fallback_key_types: device.fallback ? ["signed_curve25519"] : [],
      },
    };
  }
}
