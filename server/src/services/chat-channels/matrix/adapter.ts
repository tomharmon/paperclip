import { createHash } from "node:crypto";
import {
  Message,
  getEmoji,
  parseMarkdown,
  stringifyMarkdown,
  type Adapter,
  type AdapterPostableMessage,
  type Attachment,
  type ChatInstance,
  type EmojiValue,
  type FetchOptions,
  type FileUpload,
  type FormattedContent,
  type ThreadInfo,
  type WebhookOptions,
} from "chat";
import { MAX_ATTACHMENT_BYTES } from "../../../attachment-types.js";
import { logger } from "../../../middleware/logger.js";
import { MatrixApiError, MatrixClient } from "./client.js";
import { MatrixCryptoSession } from "./crypto.js";
import { openMatrixDevice } from "./credentials.js";
import { isRecord, relatedEventId, serverName, text, type MatrixEvent } from "./events.js";
import { matrixTextContent, splitMatrixText } from "./format.js";
import { MatrixRooms, type MatrixRoom, type MatrixRoomAccess } from "./rooms.js";
import type { MatrixState } from "./state.js";
import { MatrixSyncLoop } from "./sync.js";
import { matrixThreadId, parseMatrixThreadId, type MatrixThread } from "./thread-id.js";

export interface MatrixConnection {
  companyId: string;
  endpointId: string;
  homeserverUrl: string;
  accessToken: string;
  userId: string;
  deviceId: string;
  storeKey: string;
  intakeEpoch: string;
  allowPrivateNetwork: boolean;
}

export interface MatrixReceiverCallbacks {
  assertOwned: () => Promise<boolean>;
  onRoomAccess: (access: MatrixRoomAccess & { revision: string }) => Promise<void>;
  /** Runs the dispatch and waits until its durable admission has settled. */
  admit: (dispatch: (options: WebhookOptions) => Promise<void> | void) => Promise<void>;
  /** Returns true when the message answered a pending agent question. */
  onReply: (message: Message<MatrixEvent>) => Promise<boolean>;
  onFatalError: (message: string) => Promise<void>;
}

const ACCESS_KEY = "room-access";
const TYPING_MS = 30_000;
const FILE_TYPES = { "m.image": "image", "m.video": "video", "m.audio": "audio", "m.file": "file" } as const;
const EMOJI: Record<string, string> = {
  eyes: "👀", thumbs_up: "👍", thumbs_down: "👎", heart: "❤️", check: "✅", white_check_mark: "✅",
  x: "❌", warning: "⚠️", hourglass: "⏳", laugh: "😂", question: "❓", exclamation: "❗",
};

export class MatrixChatAdapter implements Adapter<MatrixThread, MatrixEvent> {
  readonly name = "matrix";
  readonly lockScope = "thread" as const;
  readonly botUserId: string;
  readonly client: MatrixClient;
  private readonly rooms: MatrixRooms;
  private crypto: MatrixCryptoSession | null = null;
  private chat: ChatInstance | null = null;
  private sync: MatrixSyncLoop | null = null;
  private callbacks: MatrixReceiverCallbacks | null = null;

  constructor(
    readonly userName: string,
    private readonly connection: MatrixConnection,
    readonly state: MatrixState,
    client?: MatrixClient,
  ) {
    this.botUserId = connection.userId;
    this.client = client ?? new MatrixClient(connection);
    this.rooms = new MatrixRooms({
      client: this.client,
      userId: connection.userId,
      state,
      onAccess: (access) => this.reportAccess(access),
    });
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.crypto = await openMatrixDevice({ ...this.connection, client: this.client, state: this.state });
  }

  startReceiving(callbacks: MatrixReceiverCallbacks): void {
    if (this.sync) return;
    this.callbacks = callbacks;
    this.sync = new MatrixSyncLoop({
      client: this.client,
      crypto: this.session(),
      rooms: this.rooms,
      state: this.state,
      endpointId: this.connection.endpointId,
      userId: this.botUserId,
      deviceId: this.connection.deviceId,
      intakeEpoch: this.connection.intakeEpoch,
      assertOwned: callbacks.assertOwned,
      onEvent: (roomId, event) => this.receive(roomId, event),
      onUndecryptable: (roomId, event) => this.reportUndecryptable(roomId, event),
      onFatalError: callbacks.onFatalError,
    });
    this.sync.start();
  }

  async disconnect(): Promise<void> {
    await this.sync?.stop();
    await this.crypto?.close();
    this.crypto = null;
  }

  private session(): MatrixCryptoSession {
    if (!this.crypto) throw new Error("Matrix connection is not running");
    return this.crypto;
  }

  // --- Room access -------------------------------------------------------

  /** Report only changes, so a restart does not rewrite every room. */
  private async reportAccess(access: MatrixRoomAccess): Promise<void> {
    if (!this.callbacks) return;
    const log = (await this.state.read<{ sequence: number; rooms: Record<string, string> }>(ACCESS_KEY)) ?? {
      sequence: 0,
      rooms: {},
    };
    // The name is unknown once the bot has left, so it is not a change by itself.
    const known = access.reason === "removed" ? { ...access, label: "" } : access;
    const digest = createHash("sha256").update(JSON.stringify(known)).digest("base64url").slice(0, 16);
    if (log.rooms[access.roomId] === digest) return;
    // Declining an invitation also leaves the room; it was never connected.
    if (access.reason === "removed" && !log.rooms[access.roomId]) return;
    const sequence = log.sequence + 1;
    await this.callbacks.onRoomAccess({ ...access, revision: `${sequence}:${digest}` });
    await this.state.write(ACCESS_KEY, { sequence, rooms: { ...log.rooms, [access.roomId]: digest } });
  }

  private async reportUndecryptable(roomId: string, event: MatrixEvent): Promise<void> {
    logger.warn({ endpointId: this.connection.endpointId }, "Matrix message could not be decrypted");
    // In a shared room there is no way to know the message was for the agent.
    const room = await this.rooms.get(roomId);
    if (!room.isDirect || event.sender === this.botUserId) return;
    await this.sendContent(
      room,
      matrixTextContent("I couldn't decrypt your last message. Please send it again."),
      `undecryptable:${event.event_id}`,
    );
  }

  // --- Inbound -----------------------------------------------------------

  private async receive(roomId: string, event: MatrixEvent): Promise<void> {
    if (event.sender === this.botUserId || !this.chat || !this.callbacks) return;
    const chat = this.chat;
    if (event.type === "m.room.message") {
      const room = await this.rooms.get(roomId);
      if (room.isSpace) return;
      if (room.encrypted && !event.decrypted) {
        logger.warn({ endpointId: this.connection.endpointId }, "Ignored an unencrypted message in an encrypted Matrix room");
        return;
      }
      if (relatedEventId(event.content, "m.replace")) return this.receiveEdit(room, event);
      const message = this.toMessage(room, event);
      if (!message) return;
      if (await this.callbacks.onReply(message)) return;
      await this.callbacks.admit((options) => chat.processMessage(this, message.threadId, message, options));
    } else if (event.type === "m.reaction") {
      const relation = event.content["m.relates_to"];
      const target = relatedEventId(event.content, "m.annotation");
      const key = isRecord(relation) ? text(relation.key) : null;
      const source = target && key ? await this.fetchEvent(roomId, target) : null;
      if (!source || !key) return;
      const threadId = this.threadIdFor(await this.rooms.get(roomId), source);
      const name = Object.keys(EMOJI).find((candidate) => EMOJI[candidate] === key) ?? key;
      await this.callbacks.admit((options) =>
        chat.processReaction(
          {
            adapter: this,
            added: true,
            emoji: getEmoji(name),
            rawEmoji: key,
            messageId: source.event_id,
            threadId,
            user: this.author(event.sender),
            raw: { ...event, room_id: roomId },
          },
          options,
        ),
      );
    } else if (event.type === "m.room.redaction") {
      const target = event.redacts ?? text(event.content.redacts);
      const source = target ? await this.fetchEvent(roomId, target) : null;
      if (!source || (source.type !== "m.room.message" && source.type !== "m.room.encrypted")) return;
      const threadId = this.threadIdFor(await this.rooms.get(roomId), source);
      await this.callbacks.admit((options) =>
        chat.processMessageDeleted(
          {
            adapter: this,
            channelId: this.channelIdFromThreadId(threadId),
            threadId,
            messageId: source.event_id,
            deletedAt: new Date(event.origin_server_ts),
            raw: { ...event, room_id: roomId },
          },
          options,
        ),
      );
    }
  }

  private async receiveEdit(room: MatrixRoom, event: MatrixEvent): Promise<void> {
    const source = await this.fetchEvent(room.id, relatedEventId(event.content, "m.replace")!);
    const replacement = event.content["m.new_content"];
    // The homeserver cannot check who edits an encrypted message, so check here.
    if (!source || source.sender !== event.sender || !isRecord(replacement)) return;
    const relation = source.content["m.relates_to"];
    const message = this.toMessage(room, {
      ...event,
      event_id: source.event_id,
      content: { ...replacement, ...(relation ? { "m.relates_to": relation } : {}) },
    });
    if (!message) return;
    message.metadata.dateSent = new Date(source.origin_server_ts);
    message.metadata.edited = true;
    message.metadata.editedAt = new Date(event.origin_server_ts);
    await this.callbacks!.admit((options) =>
      this.chat!.processMessageUpdated({ adapter: this, threadId: message.threadId, message }, options),
    );
  }

  /** The raw event; its relation is readable even when its text is encrypted. */
  private async fetchEvent(roomId: string, eventId: string): Promise<MatrixEvent | null> {
    try {
      return await this.client.json<MatrixEvent>(
        "GET",
        `/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`,
      );
    } catch (error) {
      if (error instanceof MatrixApiError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }
  }

  private async clearEvent(roomId: string, event: MatrixEvent): Promise<MatrixEvent | null> {
    if (event.type !== "m.room.encrypted") return event;
    const clear = await this.session().decrypt(roomId, event as unknown as Record<string, unknown>);
    if (!clear) return null;
    const relation = event.content["m.relates_to"];
    return {
      ...event,
      type: String(clear.type),
      decrypted: true,
      content: { ...(relation ? { "m.relates_to": relation } : {}), ...(clear.content as Record<string, unknown>) },
    };
  }

  private threadIdFor(room: MatrixRoom, event: MatrixEvent): string {
    const threadRoot = relatedEventId(event.content, "m.thread");
    // In a room each new message starts a thread, so the agent answers there.
    const rootEventId = threadRoot ?? (room.isDirect ? undefined : event.event_id);
    return matrixThreadId({ roomId: room.id, isDirect: room.isDirect, ...(rootEventId ? { rootEventId } : {}) });
  }

  private author(userId: string) {
    const localpart = userId.slice(1).split(":")[0] || userId;
    return {
      userId,
      userName: userId,
      fullName: localpart,
      isBot: false,
      isMe: userId === this.botUserId,
    };
  }

  private toMessage(room: MatrixRoom, event: MatrixEvent): Message<MatrixEvent> | null {
    const type = text(event.content.msgtype);
    // Automated notices must never be answered; this stops two bots looping.
    if (!type || type === "m.notice") return null;
    const attachmentType = FILE_TYPES[type as keyof typeof FILE_TYPES];
    if (!attachmentType && type !== "m.text" && type !== "m.emote") return null;
    const body = typeof event.content.body === "string" ? event.content.body : "";
    const filename = text(event.content.filename);
    const caption = attachmentType ? (filename && filename !== body ? body : "") : stripReplyFallback(event.content, body);
    const info = isRecord(event.content.info) ? event.content.info : {};
    const attachments: Attachment[] = attachmentType
      ? [
          {
            type: attachmentType,
            name: filename ?? (body || "file"),
            ...(text(info.mimetype) ? { mimeType: text(info.mimetype)! } : {}),
            ...(typeof info.size === "number" ? { size: info.size } : {}),
            fetchData: () => this.downloadAttachment(room.id, event.event_id),
          },
        ]
      : [];
    const message = new Message<MatrixEvent>({
      id: event.event_id,
      threadId: this.threadIdFor(room, event),
      text: caption,
      formatted: parseMarkdown(caption),
      raw: { ...event, room_id: room.id },
      attachments,
      author: this.author(event.sender),
      metadata: { dateSent: new Date(event.origin_server_ts), edited: false },
    });
    message.isMention = this.isMentioned(event.content);
    return message;
  }

  private isMentioned(content: Record<string, unknown>): boolean {
    const mentions = content["m.mentions"];
    if (isRecord(mentions))
      return Array.isArray(mentions.user_ids) && mentions.user_ids.includes(this.botUserId);
    // Clients that predate m.mentions only put the user in the message itself.
    const haystack = `${String(content.body ?? "")} ${String(content.formatted_body ?? "")}`;
    return haystack.includes(this.botUserId) || haystack.includes(encodeURIComponent(this.botUserId));
  }

  /** Re-read the event so its file key is never stored outside the key store. */
  async downloadAttachment(roomId: string, eventId: string): Promise<Buffer> {
    const source = await this.fetchEvent(roomId, eventId);
    const event = source ? await this.clearEvent(roomId, source) : null;
    if (!event) throw new Error("Matrix attachment is no longer available");
    const file = event.content.file;
    if (isRecord(file) && typeof file.url === "string") {
      const encrypted = await this.client.download(file.url, MAX_ATTACHMENT_BYTES);
      return Buffer.from(this.session().decryptFile(encrypted, file));
    }
    if (typeof event.content.url !== "string") throw new Error("Matrix attachment has no file");
    return Buffer.from(await this.client.download(event.content.url, MAX_ATTACHMENT_BYTES));
  }

  // --- Outbound ----------------------------------------------------------

  /**
   * Transaction IDs come from the publication, so retrying a send whose result
   * was lost returns the first message instead of posting it twice.
   */
  async publish(
    threadId: string,
    publicationId: string,
    message: { markdown: string; files?: FileUpload[] },
    options: { replaceMessageId?: string } = {},
  ): Promise<{ id: string }> {
    const thread = this.decodeThreadId(threadId);
    const room = await this.rooms.get(thread.roomId);
    let first: string | null = null;
    const parts = message.markdown.trim() ? splitMatrixText(message.markdown) : [];
    for (const [index, part] of parts.entries()) {
      const content = matrixTextContent(part);
      if (index === 0 && options.replaceMessageId) {
        await this.sendContent(
          room,
          {
            ...content,
            body: `* ${String(content.body)}`,
            "m.new_content": content,
            "m.relates_to": { rel_type: "m.replace", event_id: options.replaceMessageId },
          },
          `${publicationId}:edit:${createHash("sha256").update(part).digest("hex").slice(0, 16)}`,
        );
        first = options.replaceMessageId;
        continue;
      }
      const id = await this.sendContent(room, { ...content, ...threadRelation(thread) }, `${publicationId}:${index}`);
      first ??= id;
    }
    for (const [index, file] of (message.files ?? []).entries()) {
      const id = await this.sendContent(
        room,
        { ...(await this.uploadFile(room, file)), ...threadRelation(thread) },
        `${publicationId}:file:${index}`,
      );
      first ??= id;
    }
    if (!first) throw new Error("Matrix messages need text or a file");
    return { id: first };
  }

  private async sendContent(room: MatrixRoom, content: Record<string, unknown>, key: string): Promise<string> {
    const transaction = createHash("sha256").update(`${this.connection.endpointId}:${key}`).digest("hex");
    const type = room.encrypted ? "m.room.encrypted" : "m.room.message";
    const payload = room.encrypted
      ? await this.session().encrypt({
          roomId: room.id,
          memberIds: [...room.members],
          eventType: "m.room.message",
          content,
        })
      : content;
    const { event_id } = await this.client.json<{ event_id: string }>(
      "PUT",
      `/v3/rooms/${encodeURIComponent(room.id)}/send/${type}/${transaction}`,
      payload,
    );
    return event_id;
  }

  private async uploadFile(room: MatrixRoom, file: FileUpload): Promise<Record<string, unknown>> {
    const data = Buffer.from(file.data instanceof Blob ? await file.data.arrayBuffer() : (file.data as ArrayBuffer));
    const mimeType = file.mimeType ?? "application/octet-stream";
    const kind = mimeType.split("/")[0];
    const common = {
      msgtype: kind === "image" || kind === "video" || kind === "audio" ? `m.${kind}` : "m.file",
      body: file.filename,
      filename: file.filename,
      info: { mimetype: mimeType, size: data.byteLength },
      "m.mentions": {},
    };
    if (!room.encrypted) return { ...common, url: await this.client.upload(data, mimeType) };
    const encrypted = this.session().encryptFile(data);
    const url = await this.client.upload(encrypted.data, "application/octet-stream");
    return { ...common, file: { ...encrypted.info, url } };
  }

  async postMessage(threadId: string, message: AdapterPostableMessage) {
    const { id } = await this.publish(threadId, `post:${crypto.randomUUID()}`, {
      markdown: postableMarkdown(message),
      files: postableFiles(message),
    });
    return { id, threadId, raw: {} as MatrixEvent };
  }

  async editMessage(threadId: string, messageId: string, message: AdapterPostableMessage) {
    const { id } = await this.publish(
      threadId,
      `post:${crypto.randomUUID()}`,
      { markdown: postableMarkdown(message), files: postableFiles(message) },
      { replaceMessageId: messageId },
    );
    return { id, threadId, raw: {} as MatrixEvent };
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    await this.redact(this.decodeThreadId(threadId).roomId, messageId);
  }

  private async redact(roomId: string, eventId: string): Promise<void> {
    const transaction = createHash("sha256").update(`redact:${eventId}`).digest("hex");
    await this.client.json(
      "PUT",
      `/v3/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${transaction}`,
      {},
    );
  }

  private reactionKey(messageId: string, emoji: string) {
    return `reaction:${messageId}:${emoji}`;
  }

  async addReaction(threadId: string, messageId: string, emoji: EmojiValue | string): Promise<void> {
    const { roomId } = this.decodeThreadId(threadId);
    const key = emojiKey(emoji);
    const stateKey = this.reactionKey(messageId, key);
    if (await this.state.read(stateKey)) return;
    try {
      const { event_id } = await this.client.json<{ event_id: string }>(
        "PUT",
        `/v3/rooms/${encodeURIComponent(roomId)}/send/m.reaction/${crypto.randomUUID()}`,
        { "m.relates_to": { rel_type: "m.annotation", event_id: messageId, key } },
      );
      await this.state.write(stateKey, event_id, 30 * 24 * 60 * 60_000);
    } catch (error) {
      if (error instanceof MatrixApiError && error.code === "M_DUPLICATE_ANNOTATION") return;
      throw error;
    }
  }

  async removeReaction(threadId: string, messageId: string, emoji: EmojiValue | string): Promise<void> {
    const stateKey = this.reactionKey(messageId, emojiKey(emoji));
    const eventId = await this.state.read<string>(stateKey);
    if (!eventId) return;
    await this.redact(this.decodeThreadId(threadId).roomId, eventId);
    await this.state.write(stateKey, "", 1);
  }

  async startTyping(threadId: string): Promise<void> {
    await this.setTyping(threadId, true);
  }

  async endTyping(threadId: string): Promise<void> {
    await this.setTyping(threadId, false);
  }

  private async setTyping(threadId: string, typing: boolean): Promise<void> {
    const { roomId } = this.decodeThreadId(threadId);
    await this.client.json(
      "PUT",
      `/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(this.botUserId)}`,
      typing ? { typing, timeout: TYPING_MS } : { typing },
    );
  }

  // --- Lookup ------------------------------------------------------------

  encodeThreadId(thread: MatrixThread): string {
    return matrixThreadId(thread);
  }

  decodeThreadId(threadId: string): MatrixThread {
    const thread = parseMatrixThreadId(threadId);
    if (!thread) throw new Error("Matrix conversation identity is invalid");
    return thread;
  }

  channelIdFromThreadId(threadId: string): string {
    const { roomId, isDirect } = this.decodeThreadId(threadId);
    return matrixThreadId({ roomId, isDirect });
  }

  isDM(threadId: string): boolean {
    return this.decodeThreadId(threadId).isDirect;
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { roomId, isDirect } = this.decodeThreadId(threadId);
    const room = await this.rooms.get(roomId);
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      channelName: room.name,
      isDM: isDirect,
      metadata: {},
    };
  }

  async fetchChannelInfo(channelId: string) {
    const info = await this.fetchThread(channelId);
    return { id: channelId, name: info.channelName, isDM: info.isDM, metadata: {} };
  }

  async fetchMessage(threadId: string, messageId: string): Promise<Message<MatrixEvent> | null> {
    const { roomId } = this.decodeThreadId(threadId);
    const source = await this.fetchEvent(roomId, messageId);
    const event = source ? await this.clearEvent(roomId, source) : null;
    return event ? this.toMessage(await this.rooms.get(roomId), event) : null;
  }

  async fetchMessages(threadId: string, options?: FetchOptions) {
    const { roomId, rootEventId } = this.decodeThreadId(threadId);
    const room = encodeURIComponent(roomId);
    const query = { dir: "b", limit: String(Math.min(options?.limit ?? 50, 100)), from: options?.cursor };
    const page = rootEventId
      ? await this.client.json<{ chunk: MatrixEvent[]; next_batch?: string }>(
          "GET",
          `/v1/rooms/${room}/relations/${encodeURIComponent(rootEventId)}/m.thread`,
          undefined,
          { query },
        )
      : await this.client.json<{ chunk: MatrixEvent[]; end?: string }>("GET", `/v3/rooms/${room}/messages`, undefined, {
          query,
        });
    const next = "next_batch" in page ? page.next_batch : (page as { end?: string }).end;
    const events = [...page.chunk];
    // The root is not part of its own thread's relations.
    const root = rootEventId && !next ? await this.fetchEvent(roomId, rootEventId) : null;
    if (root) events.push(root);
    const messages: Message<MatrixEvent>[] = [];
    for (const source of events.reverse()) {
      const event = source.state_key === undefined ? await this.clearEvent(roomId, source) : null;
      if (event?.type !== "m.room.message" || relatedEventId(event.content, "m.replace")) continue;
      const message = this.toMessage(await this.rooms.get(roomId), event);
      if (message) messages.push(message);
    }
    return { messages, ...(next ? { nextCursor: next } : {}) };
  }

  async getUser(userId: string) {
    const profile = await this.client
      .json<{ displayname?: string }>("GET", `/v3/profile/${encodeURIComponent(userId)}`)
      .catch(() => ({}) as { displayname?: string });
    const author = this.author(userId);
    return { userId, userName: userId, fullName: profile.displayname ?? author.fullName, isBot: false };
  }

  parseMessage(raw: MatrixEvent): Message<MatrixEvent> {
    const roomId = text(raw.room_id);
    if (!roomId) throw new Error("Matrix message has no room");
    const message = this.toMessage(
      { id: roomId, name: roomId, encrypted: false, isSpace: false, isDirect: false, members: new Set() },
      raw,
    );
    if (!message) throw new Error("Matrix event is not a message");
    return message;
  }

  renderFormatted(content: FormattedContent): string {
    return stringifyMarkdown(content);
  }

  async handleWebhook(): Promise<Response> {
    return new Response("Matrix messages arrive over an authenticated sync", { status: 405 });
  }

  /** The bot's own homeserver; only its people may add the bot to rooms. */
  get homeserverName(): string | null {
    return serverName(this.botUserId);
  }
}

function threadRelation(thread: MatrixThread): Record<string, unknown> {
  if (!thread.rootEventId) return {};
  return {
    "m.relates_to": {
      rel_type: "m.thread",
      event_id: thread.rootEventId,
      is_falling_back: true,
      "m.in_reply_to": { event_id: thread.rootEventId },
    },
  };
}

/** Older clients quote the original message at the top of a reply. */
function stripReplyFallback(content: Record<string, unknown>, body: string): string {
  const relation = content["m.relates_to"];
  if (!isRecord(relation) || !isRecord(relation["m.in_reply_to"]) || !body.startsWith("> <")) return body;
  return body.replace(/^(?:> .*(?:\n|$))+\n?/, "");
}

function emojiKey(emoji: EmojiValue | string): string {
  const name = (typeof emoji === "string" ? emoji : emoji.name).replace(/^:+|:+$/g, "");
  return EMOJI[name] ?? name;
}

function postableMarkdown(message: AdapterPostableMessage): string {
  if (typeof message === "string") return message;
  if ("markdown" in message) return message.markdown;
  if ("raw" in message) return message.raw;
  if ("ast" in message) return stringifyMarkdown(message.ast);
  if ("fallbackText" in message) return message.fallbackText ?? "";
  throw new Error("Matrix messages need text");
}

function postableFiles(message: AdapterPostableMessage): FileUpload[] {
  return typeof message === "object" && "files" in message ? (message.files ?? []) : [];
}
