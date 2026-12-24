import { logger } from "../../../middleware/logger.js";
import { redactSensitiveText } from "../../../redaction.js";
import { isMatrixAuthFailure, MatrixApiError, type MatrixClient } from "./client.js";
import type { MatrixCryptoSession } from "./crypto.js";
import type { MatrixEvent, MatrixSyncResponse } from "./events.js";
import type { MatrixRooms } from "./rooms.js";
import type { MatrixState } from "./state.js";

const LONG_POLL_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_GAP_PAGES = 10;
const MAX_PENDING_EVENTS = 200;
const PENDING_EXPIRY_MS = 2 * 60_000;
const MAX_EVENT_ATTEMPTS = 6;
const SINCE_KEY = "sync-since";
const PENDING_KEY = "undecrypted-events";

type SyncPosition = { token: string; deviceId: string; intakeEpoch: string };
type PendingEvent = { roomId: string; event: MatrixEvent; firstSeenAt: number };

const SYNC_FILTER = JSON.stringify({
  presence: { types: [] },
  account_data: { types: [] },
  room: { account_data: { types: [] }, ephemeral: { types: [] }, timeline: { limit: 50 } },
});

export interface MatrixSyncOptions {
  client: MatrixClient;
  crypto: Pick<MatrixCryptoSession, "receiveSync" | "decrypt">;
  rooms: Pick<MatrixRooms, "observe" | "acceptInvite" | "removed" | "adopt" | "refreshSpaces" | "followPendingSpaces" | "spaceDelayMs">;
  state: Pick<MatrixState, "read" | "write">;
  endpointId: string;
  userId: string;
  deviceId: string;
  /** Changes when a paused connection resumes; earlier messages are skipped. */
  intakeEpoch: string;
  /** Checked before and after each long poll; a lost lease stops the loop. */
  assertOwned: () => Promise<boolean>;
  onEvent: (roomId: string, event: MatrixEvent) => Promise<void>;
  onUndecryptable: (roomId: string, event: MatrixEvent) => Promise<void>;
  onFatalError: (message: string) => Promise<void>;
}

/**
 * Matrix delivers messages to ordinary accounts only through /sync. The server
 * holds each request until something happens, so an idle connection costs one
 * request per 30 seconds. It runs only for the leased owner of an active
 * connection and stops when the connection is paused, removed, or handed over.
 *
 * The position is saved only after every event in a batch is admitted. A crash
 * therefore repeats a batch, and the delivery ledger removes the duplicates.
 */
export class MatrixSyncLoop {
  private abort: AbortController | null = null;
  private task: Promise<void> | null = null;
  private readonly eventFailures = new Map<string, number>();

  constructor(private readonly options: MatrixSyncOptions) {}

  start(): void {
    if (this.task) return;
    const abort = new AbortController();
    this.abort = abort;
    this.task = this.run(abort.signal).finally(() => {
      this.task = null;
    });
  }

  async stop(): Promise<void> {
    this.abort?.abort();
    await this.task;
  }

  private async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    let refreshed = false;
    while (!signal.aborted) {
      try {
        if (!(await this.options.assertOwned())) return;
        if (!refreshed) {
          await this.options.rooms.refreshSpaces();
          refreshed = true;
        }
        await this.syncOnce(signal);
        failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        if (isMatrixAuthFailure(error)) {
          await this.options.onFatalError(
            "The Matrix homeserver no longer accepts this bot's access token. Reconnect it with a new token.",
          );
          return;
        }
        failures = Math.min(failures + 1, 8);
        logger.warn(
          {
            endpointId: this.options.endpointId,
            failures,
            error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
          },
          "Matrix sync failed; backing off",
        );
        const requested = error instanceof MatrixApiError ? error.retryAfterMs : undefined;
        await wait(Math.min(requested ?? 1_000 * 2 ** (failures - 1), MAX_BACKOFF_MS), signal);
      }
    }
  }

  async syncOnce(signal?: AbortSignal): Promise<void> {
    const { client, crypto, rooms, state } = this.options;
    const saved = await state.read<SyncPosition>(SINCE_KEY);
    // A new device cannot read messages encrypted for the previous one.
    const since = saved?.deviceId === this.options.deviceId ? saved.token : null;
    // One response covers everything missed, so skipping it skips the whole pause.
    const admitting = since !== null && saved!.intakeEpoch === this.options.intakeEpoch;
    await rooms.followPendingSpaces();
    const waitMs = admitting ? Math.min(rooms.spaceDelayMs ?? LONG_POLL_MS, LONG_POLL_MS) : 0;
    const sync = await client.json<MatrixSyncResponse>("GET", "/v3/sync", undefined, {
      query: { filter: SYNC_FILTER, since: since ?? undefined, timeout: String(waitMs) },
      signal,
      timeoutMs: LONG_POLL_MS + 30_000,
    });
    if (signal?.aborted || !(await this.options.assertOwned())) return;
    // Room keys arrive here and are stored before any message that needs them.
    await crypto.receiveSync(sync);

    for (const roomId of Object.keys(sync.rooms?.leave ?? {})) await rooms.removed(roomId);
    // Messages sent before the connection existed are not work for the agent.
    if (!since) await rooms.adopt(Object.keys(sync.rooms?.join ?? {}));
    else {
      if (admitting) await this.retryPending();
      else await state.write(PENDING_KEY, []);
      for (const [roomId, joined] of Object.entries(sync.rooms?.join ?? {})) {
        const timeline = joined.timeline?.events ?? [];
        await rooms.observe(roomId, [...(joined.state?.events ?? []), ...timeline]);
        if (!admitting) continue;
        const missed =
          joined.timeline?.limited && joined.timeline.prev_batch && !timeline.some((event) => this.isOwnJoin(event))
            ? await this.fillGap(roomId, joined.timeline.prev_batch, since)
            : [];
        const events = [...missed, ...timeline];
        // A room's earlier messages were not sent to the bot.
        const joinedAt = events.findLastIndex((event) => this.isOwnJoin(event));
        for (const event of events.slice(joinedAt + 1)) await this.admitOnce(roomId, event);
      }
    }
    for (const [roomId, invite] of Object.entries(sync.rooms?.invite ?? {})) {
      try {
        await rooms.acceptInvite(roomId, invite.invite_state?.events ?? []);
      } catch (error) {
        // An invitation can be withdrawn before it is accepted.
        if (!(error instanceof MatrixApiError) || (error.status !== 403 && error.status !== 404)) throw error;
      }
    }
    if (!(await this.options.assertOwned())) return;
    await state.write<SyncPosition>(SINCE_KEY, {
      token: sync.next_batch,
      deviceId: this.options.deviceId,
      intakeEpoch: this.options.intakeEpoch,
    });
    this.eventFailures.clear();
  }

  /** The bot entering a room, as opposed to changing its name in one. */
  private isOwnJoin(event: MatrixEvent): boolean {
    return (
      event.type === "m.room.member" &&
      event.state_key === this.options.userId &&
      event.content.membership === "join" &&
      event.unsigned?.prev_content?.membership !== "join"
    );
  }

  private async fillGap(roomId: string, from: string, since: string): Promise<MatrixEvent[]> {
    const missed: MatrixEvent[] = [];
    let token: string | undefined = from;
    for (let page = 0; token && page < MAX_GAP_PAGES; page++) {
      const response: { chunk?: MatrixEvent[]; end?: string } = await this.options.client.json(
        "GET",
        `/v3/rooms/${encodeURIComponent(roomId)}/messages`,
        undefined,
        { query: { dir: "b", from: token, to: since, limit: "100" } },
      );
      missed.push(...(response.chunk ?? []));
      if (!response.chunk?.length || response.chunk.some((event) => this.isOwnJoin(event))) break;
      token = response.end;
    }
    return missed.reverse();
  }

  /** One message that can never be processed must not block every other room. */
  private async admitOnce(roomId: string, event: MatrixEvent): Promise<void> {
    try {
      await this.admit(roomId, event);
    } catch (error) {
      if (isMatrixAuthFailure(error)) throw error;
      const failures = (this.eventFailures.get(event.event_id) ?? 0) + 1;
      this.eventFailures.set(event.event_id, failures);
      if (failures < MAX_EVENT_ATTEMPTS || !(await this.options.assertOwned())) throw error;
      logger.error(
        {
          endpointId: this.options.endpointId,
          error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        },
        "Skipped a Matrix event that repeatedly could not be processed",
      );
    }
  }

  private async admit(roomId: string, event: MatrixEvent): Promise<void> {
    if (event.type !== "m.room.encrypted") {
      if (event.state_key === undefined) await this.options.onEvent(roomId, { ...event, decrypted: undefined });
      return;
    }
    const clear = await this.decrypt(roomId, event);
    if (clear) await this.options.onEvent(roomId, clear);
    else {
      const pending = (await this.options.state.read<PendingEvent[]>(PENDING_KEY)) ?? [];
      if (pending.some((entry) => entry.event.event_id === event.event_id)) return;
      await this.options.state.write(
        PENDING_KEY,
        [...pending, { roomId, event, firstSeenAt: Date.now() }].slice(-MAX_PENDING_EVENTS),
      );
    }
  }

  private async decrypt(roomId: string, event: MatrixEvent): Promise<MatrixEvent | null> {
    const clear = await this.options.crypto.decrypt(roomId, event as unknown as Record<string, unknown>);
    if (!clear || typeof clear.type !== "string") return null;
    // Relations stay outside the ciphertext, so the server can thread messages.
    const relation = event.content["m.relates_to"];
    const content = (clear.content ?? {}) as Record<string, unknown>;
    return {
      ...event,
      type: clear.type,
      decrypted: true,
      content: relation && !content["m.relates_to"] ? { ...content, "m.relates_to": relation } : content,
    };
  }

  /** A room key can arrive after the message it unlocks. */
  private async retryPending(): Promise<void> {
    const pending = (await this.options.state.read<PendingEvent[]>(PENDING_KEY)) ?? [];
    if (pending.length === 0) return;
    const remaining: PendingEvent[] = [];
    const expired: PendingEvent[] = [];
    for (const entry of pending) {
      const clear = await this.decrypt(entry.roomId, entry.event);
      if (clear) await this.options.onEvent(entry.roomId, clear);
      else if (Date.now() - entry.firstSeenAt > PENDING_EXPIRY_MS) expired.push(entry);
      else remaining.push(entry);
    }
    await this.options.state.write(PENDING_KEY, remaining);
    for (const entry of expired) await this.options.onUndecryptable(entry.roomId, entry.event);
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal.addEventListener("abort", finish, { once: true });
  });
}
