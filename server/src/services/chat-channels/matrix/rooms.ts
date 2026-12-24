import { logger } from "../../../middleware/logger.js";
import { redactSensitiveText } from "../../../redaction.js";
import { isMatrixAuthFailure, MatrixApiError, type MatrixClient } from "./client.js";
import { isRecord, serverName, text, type MatrixEvent } from "./events.js";
import type { MatrixState } from "./state.js";

const MAX_SPACE_DEPTH = 4;
const MAX_SPACE_ROOMS = 500;
const MAX_SPACE_RETRY_MS = 60_000;

export interface MatrixRoom {
  id: string;
  name: string;
  encrypted: boolean;
  isSpace: boolean;
  isDirect: boolean;
  members: Set<string>;
}

export interface MatrixRoomAccess {
  roomId: string;
  label: string;
  parentSpaceId?: string;
  availability: "available" | "unavailable";
  /** Why Paperclip is not in a room that belongs to a connected space. */
  reason?: "invite_required" | "join_failed" | "removed";
}

type SpaceIndex = Record<string, string[]>;
const SPACES_KEY = "spaces";
const DIRECT_KEY = "direct-rooms";
const encryptedKey = (roomId: string) => `encrypted:${roomId}`;

/**
 * Owns which rooms the bot is in. Inviting the bot to a space is the grant:
 * every room listed in that space is joined and enabled, and leaving the space
 * or removing a room from it takes the access away again.
 */
export class MatrixRooms {
  private readonly rooms = new Map<string, Promise<MatrixRoom>>();
  /** Spaces whose rooms still have to be joined. Homeservers rate-limit joins. */
  private readonly pendingSpaces = new Set<string>();
  private spaceFailures = 0;
  private spaceRetryAt = 0;

  constructor(
    private readonly options: {
      client: MatrixClient;
      userId: string;
      state: MatrixState;
      onAccess: (access: MatrixRoomAccess) => Promise<void>;
    },
  ) {}

  get(roomId: string): Promise<MatrixRoom> {
    const existing = this.rooms.get(roomId);
    if (existing) return existing;
    const loading = this.load(roomId);
    this.rooms.set(roomId, loading);
    loading.catch(() => {
      if (this.rooms.get(roomId) === loading) this.rooms.delete(roomId);
    });
    return loading;
  }

  private async load(roomId: string): Promise<MatrixRoom> {
    const [events, wasEncrypted, direct] = await Promise.all([
      this.options.client.json<MatrixEvent[]>("GET", `/v3/rooms/${encodeURIComponent(roomId)}/state`),
      this.options.state.read<boolean>(encryptedKey(roomId)),
      this.options.state.read<string[]>(DIRECT_KEY),
    ]);
    const room: MatrixRoom = {
      id: roomId,
      name: roomId,
      encrypted: wasEncrypted === true,
      isSpace: false,
      isDirect: false,
      members: new Set(),
    };
    for (const event of events) await this.applyState(room, event);
    // A third person turns a direct chat into a shared room.
    room.isDirect = (direct ?? []).includes(roomId) && room.members.size <= 2;
    return room;
  }

  private async applyState(room: MatrixRoom, event: MatrixEvent): Promise<void> {
    if (event.type === "m.room.create") room.isSpace = event.content.type === "m.space";
    else if (event.type === "m.room.name") room.name = text(event.content.name) ?? room.id;
    else if (event.type === "m.room.encryption" && !room.encrypted) {
      room.encrypted = true;
      // Encryption cannot be turned off. Remember it, so a homeserver that later
      // omits this state cannot make the bot answer in plaintext.
      await this.options.state.write(encryptedKey(room.id), true);
    } else if (event.type === "m.room.member" && event.state_key) {
      if (event.content.membership === "join") room.members.add(event.state_key);
      else room.members.delete(event.state_key);
    }
  }

  /** Apply room state from sync, then follow rooms added to or removed from a space. */
  async observe(roomId: string, events: MatrixEvent[]): Promise<void> {
    const stateEvents = events.filter((event) => event.state_key !== undefined);
    if (stateEvents.length === 0) return;
    const room = await this.get(roomId);
    const previousName = room.name;
    for (const event of stateEvents) await this.applyState(room, event);
    if (room.members.size > 2) room.isDirect = false;
    if (room.isSpace) {
      if (!stateEvents.some((event) => event.type === "m.space.child")) return;
      // A nested space belongs to the connected space above it.
      const connected = await this.spaceIds();
      this.queueSpaces(connected.includes(roomId) ? [roomId] : connected);
    } else if (room.name !== previousName && !room.isDirect) {
      await this.report(room, await this.parentOf(roomId));
    }
  }

  async acceptInvite(roomId: string, events: MatrixEvent[]): Promise<void> {
    const invitation = events.find(
      (event) => event.type === "m.room.member" && event.state_key === this.options.userId,
    );
    // Anyone on a federated server can invite any account. Only people who share
    // the bot's homeserver may give it access to rooms.
    if (!invitation || serverName(invitation.sender) !== serverName(this.options.userId)) {
      await this.leave(roomId);
      return;
    }
    await this.options.client.json("POST", `/v3/join/${encodeURIComponent(roomId)}`, {});
    if (invitation.content.is_direct === true) await this.rememberDirect(roomId);
    this.rooms.delete(roomId);
    await this.connect(await this.get(roomId));
  }

  /** Take over rooms the bot was already in when it was connected. */
  async adopt(roomIds: string[]): Promise<void> {
    for (const roomId of roomIds) {
      const room = await this.get(roomId);
      // The original invitation is gone. Clients leave direct chats unnamed.
      if (!room.isSpace && room.name === room.id && room.members.size <= 2) {
        await this.rememberDirect(roomId);
        room.isDirect = true;
      }
      await this.connect(room);
    }
  }

  private async connect(room: MatrixRoom): Promise<void> {
    if (room.isSpace) {
      const spaces = await this.spaces();
      // Saved before joining its rooms, so a restart resumes where this stopped.
      if (!spaces[room.id]) await this.options.state.write(SPACES_KEY, { ...spaces, [room.id]: [] });
      this.queueSpaces([room.id]);
    } else if (!room.isDirect) await this.report(room, await this.parentOf(room.id));
  }

  private async rememberDirect(roomId: string): Promise<void> {
    const direct = (await this.options.state.read<string[]>(DIRECT_KEY)) ?? [];
    if (!direct.includes(roomId)) await this.options.state.write(DIRECT_KEY, [...direct, roomId]);
  }

  /** The bot was removed from a room or a space. */
  async removed(roomId: string): Promise<void> {
    const cached = await this.rooms.get(roomId)?.catch(() => null);
    this.rooms.delete(roomId);
    const spaces = await this.spaces();
    const children = spaces[roomId];
    if (children) {
      this.pendingSpaces.delete(roomId);
      delete spaces[roomId];
      await this.options.state.write(SPACES_KEY, spaces);
      for (const child of children) if (!isListed(spaces, child)) await this.release(child);
      return;
    }
    await this.options.onAccess({
      roomId,
      label: cached?.name ?? roomId,
      availability: "unavailable",
      reason: "removed",
    });
  }

  /** Rejoin the current contents of every connected space, for example after downtime. */
  async refreshSpaces(): Promise<void> {
    this.queueSpaces(await this.spaceIds());
  }

  private queueSpaces(spaceIds: string[]): void {
    for (const spaceId of spaceIds) this.pendingSpaces.add(spaceId);
  }

  /** How long until more space rooms can be joined, or null when none are waiting. */
  get spaceDelayMs(): number | null {
    return this.pendingSpaces.size ? Math.max(0, this.spaceRetryAt - Date.now()) : null;
  }

  /**
   * Join the rooms of waiting spaces. A rate limit or outage leaves the space
   * waiting instead of failing the sync, so other rooms keep working meanwhile.
   */
  async followPendingSpaces(): Promise<void> {
    if (Date.now() < this.spaceRetryAt) return;
    for (const spaceId of [...this.pendingSpaces]) {
      try {
        await this.followSpace(spaceId);
        this.pendingSpaces.delete(spaceId);
        this.spaceFailures = 0;
        this.spaceRetryAt = 0;
      } catch (error) {
        if (isMatrixAuthFailure(error)) throw error;
        if (error instanceof MatrixApiError && error.code === "M_FORBIDDEN") {
          // The bot is no longer in this space; its leave event does the cleanup.
          this.pendingSpaces.delete(spaceId);
          continue;
        }
        this.spaceFailures = Math.min(this.spaceFailures + 1, 7);
        const requested = error instanceof MatrixApiError ? error.retryAfterMs : undefined;
        this.spaceRetryAt = Date.now() + Math.min(requested ?? 1_000 * 2 ** this.spaceFailures, MAX_SPACE_RETRY_MS);
        logger.warn(
          { spaceId, error: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
          "Matrix space rooms are not all joined yet; retrying",
        );
        return;
      }
    }
  }

  async spaceIds(): Promise<string[]> {
    return Object.keys(await this.spaces());
  }

  private async spaces(): Promise<SpaceIndex> {
    return (await this.options.state.read<SpaceIndex>(SPACES_KEY)) ?? {};
  }

  private async parentOf(roomId: string): Promise<string | undefined> {
    const spaces = await this.spaces();
    return Object.keys(spaces).find((spaceId) => spaces[spaceId]!.includes(roomId));
  }

  private async followSpace(spaceId: string): Promise<void> {
    const found = new Set<string>();
    const { joined_rooms } = await this.options.client.json<{ joined_rooms: string[] }>("GET", "/v3/joined_rooms");
    await this.collect(spaceId, spaceId, found, new Set([spaceId]), new Set(joined_rooms), 0);
    const spaces = await this.spaces();
    const previous = spaces[spaceId] ?? [];
    spaces[spaceId] = [...found];
    await this.options.state.write(SPACES_KEY, spaces);
    for (const roomId of previous)
      if (!found.has(roomId) && !isListed(spaces, roomId)) await this.release(roomId);
  }

  private async collect(
    rootId: string,
    spaceId: string,
    found: Set<string>,
    visited: Set<string>,
    joined: ReadonlySet<string>,
    depth: number,
  ): Promise<void> {
    const state = await this.options.client.json<MatrixEvent[]>(
      "GET",
      `/v3/rooms/${encodeURIComponent(spaceId)}/state`,
    );
    for (const child of state) {
      if (child.type !== "m.space.child" || !child.state_key) continue;
      // Clearing `via` is how a room is removed from a space.
      const via = Array.isArray(child.content.via)
        ? child.content.via.filter((server): server is string => typeof server === "string")
        : [];
      if (via.length === 0 || visited.has(child.state_key)) continue;
      if (visited.size > MAX_SPACE_ROOMS) {
        logger.warn({ spaceId: rootId, limit: MAX_SPACE_ROOMS }, "Matrix space has more rooms than Paperclip follows");
        return;
      }
      visited.add(child.state_key);
      const room = joined.has(child.state_key)
        ? await this.get(child.state_key)
        : await this.join(child.state_key, via, rootId);
      if (room?.isSpace) {
        if (depth + 1 < MAX_SPACE_DEPTH) await this.collect(rootId, room.id, found, visited, joined, depth + 1);
        continue;
      }
      found.add(child.state_key);
      if (room) await this.report(room, rootId);
    }
  }

  private async join(roomId: string, via: string[], spaceId: string): Promise<MatrixRoom | null> {
    try {
      const query = new URLSearchParams();
      for (const server of via.slice(0, 3)) {
        query.append("via", server);
        query.append("server_name", server);
      }
      await this.options.client.json("POST", `/v3/join/${encodeURIComponent(roomId)}?${query}`, {});
      this.rooms.delete(roomId);
      return await this.get(roomId);
    } catch (error) {
      // Rate limits and outages must retry the whole space, not hide a room.
      if (!(error instanceof MatrixApiError) || (error.code !== "M_FORBIDDEN" && error.status !== 404)) throw error;
      await this.options.onAccess({
        roomId,
        label: (await this.roomName(roomId)) ?? roomId,
        parentSpaceId: spaceId,
        availability: "unavailable",
        reason: error.code === "M_FORBIDDEN" ? "invite_required" : "join_failed",
      });
      return null;
    }
  }

  private async roomName(roomId: string): Promise<string | null> {
    const summary = await this.options.client
      .json<unknown>("GET", `/v1/room_summary/${encodeURIComponent(roomId)}`)
      .catch(() => null);
    return isRecord(summary) ? text(summary.name) : null;
  }

  private async report(room: MatrixRoom, parentSpaceId?: string): Promise<void> {
    await this.options.onAccess({
      roomId: room.id,
      label: room.name,
      ...(parentSpaceId ? { parentSpaceId } : {}),
      availability: "available",
    });
  }

  private async release(roomId: string): Promise<void> {
    const cached = await this.rooms.get(roomId)?.catch(() => null);
    await this.options.onAccess({
      roomId,
      label: cached?.name ?? roomId,
      availability: "unavailable",
      reason: "removed",
    });
    await this.leave(roomId);
  }

  private async leave(roomId: string): Promise<void> {
    this.rooms.delete(roomId);
    await this.options.client
      .json("POST", `/v3/rooms/${encodeURIComponent(roomId)}/leave`, {})
      .catch((error: unknown) => {
        if (error instanceof MatrixApiError && (error.status === 403 || error.status === 404)) return;
        logger.warn(
          { error: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
          "Matrix room could not be left",
        );
      });
  }
}

function isListed(spaces: SpaceIndex, roomId: string): boolean {
  return Object.values(spaces).some((children) => children.includes(roomId));
}
