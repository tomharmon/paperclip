import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type * as MatrixCrypto from "@matrix-org/matrix-sdk-crypto-nodejs";
import { resolvePaperclipInstanceRoot } from "../../../home-paths.js";
import { MatrixApiError, type MatrixClient } from "./client.js";

type CryptoModule = typeof MatrixCrypto;
type OutgoingRequest = Awaited<ReturnType<MatrixCrypto.OlmMachine["outgoingRequests"]>>[number];

// The package exports ambient const enums, which isolated modules cannot read.
const REQUEST = { upload: 0, query: 1, claim: 2, toDevice: 3, signatures: 4, roomMessage: 5 } as const;
const SQLITE_STORE = 0;
const MISMATCHED_SENDER = 4;
const MAX_REQUEST_ROUNDS = 5;

let cryptoModule: Promise<CryptoModule> | null = null;

/** Loaded on first use: the native library is optional and absent on some hosts. */
export function loadMatrixCrypto(): Promise<CryptoModule> {
  cryptoModule ??= import("@matrix-org/matrix-sdk-crypto-nodejs")
    .then((module) => module.default as unknown as CryptoModule)
    .catch((cause: unknown) => {
      cryptoModule = null;
      throw new MatrixDeviceError(
        "Matrix encryption is unavailable because its native library is not installed on this server. Reinstall Paperclip's dependencies with network access to github.com, then try again.",
        { cause },
      );
    });
  return cryptoModule;
}

export function matrixEndpointStorePath(input: { companyId: string; endpointId: string }): string {
  for (const segment of [input.companyId, input.endpointId])
    if (!/^[a-zA-Z0-9_-]+$/.test(segment)) throw new Error("Invalid Matrix key store scope");
  return path.join(resolvePaperclipInstanceRoot(), "matrix-keys", input.companyId, input.endpointId);
}

/** Remove every local key of a deleted company. */
export async function deleteMatrixCompanyKeys(companyId: string): Promise<void> {
  await rm(path.dirname(matrixEndpointStorePath({ companyId, endpointId: "any" })), { recursive: true, force: true });
}

/** One directory per bot device: keys must never be shared between devices. */
export function matrixStorePath(input: { companyId: string; endpointId: string; deviceId: string }): string {
  return path.join(matrixEndpointStorePath(input), Buffer.from(input.deviceId).toString("base64url"));
}

export interface MatrixSyncCryptoInput {
  to_device?: { events?: unknown[] };
  device_lists?: { changed?: string[]; left?: string[] };
  device_one_time_keys_count?: Record<string, number>;
  device_unused_fallback_key_types?: string[];
}

export class MatrixCryptoSession {
  /** The state machine requires key claims and room-key sharing to not overlap. */
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly sdk: CryptoModule,
    private readonly machine: MatrixCrypto.OlmMachine,
    private readonly client: MatrixClient,
  ) {}

  static async open(input: {
    client: MatrixClient;
    userId: string;
    deviceId: string;
    storePath: string;
    storeKey: string;
  }): Promise<MatrixCryptoSession> {
    const sdk = await loadMatrixCrypto();
    await mkdir(input.storePath, { recursive: true, mode: 0o700 });
    const machine = await sdk.OlmMachine.initialize(
      new sdk.UserId(input.userId),
      new sdk.DeviceId(input.deviceId),
      input.storePath,
      input.storeKey,
      SQLITE_STORE as MatrixCrypto.StoreType,
    );
    return new MatrixCryptoSession(sdk, machine, input.client);
  }

  /** Public signing key; identifies which local key store a device belongs to. */
  get identityKey(): string {
    return this.machine.identityKeys.ed25519.toBase64();
  }

  /** The signing key the homeserver has for this device, if any app published one. */
  async publishedDeviceKey(): Promise<string | null> {
    const userId = this.machine.userId.toString();
    const deviceId = this.machine.deviceId.toString();
    const published = await this.client.json<{
      device_keys?: Record<string, Record<string, { keys?: Record<string, string> }>>;
    }>("POST", "/v3/keys/query", { device_keys: { [userId]: [deviceId] } });
    return published.device_keys?.[userId]?.[deviceId]?.keys?.[`ed25519:${deviceId}`] ?? null;
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(() => {
      if (this.closed) throw new Error("Matrix encryption session is closed");
      return work();
    });
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async dispatch(request: OutgoingRequest | MatrixCrypto.KeysClaimRequest): Promise<void> {
    const type = request.type as number;
    let response: unknown;
    if (type === REQUEST.upload) response = await this.client.json("POST", "/v3/keys/upload", request.body);
    else if (type === REQUEST.query) response = await this.client.json("POST", "/v3/keys/query", request.body);
    else if (type === REQUEST.claim) response = await this.client.json("POST", "/v3/keys/claim", request.body);
    else if (type === REQUEST.toDevice) {
      const message = request as MatrixCrypto.ToDeviceRequest;
      response = await this.client.json(
        "PUT",
        `/v3/sendToDevice/${encodeURIComponent(message.eventType)}/${encodeURIComponent(message.txnId)}`,
        message.body,
      );
    } else if (type === REQUEST.signatures) {
      // The library wraps the user map in `signed_keys`; the endpoint takes the map.
      const { signed_keys } = JSON.parse(request.body) as { signed_keys: unknown };
      response = await this.client.json("POST", "/v3/keys/signatures/upload", signed_keys);
    } else if (type === REQUEST.roomMessage) {
      const message = request as MatrixCrypto.RoomMessageRequest;
      response = await this.client.json(
        "PUT",
        `/v3/rooms/${encodeURIComponent(message.roomId)}/send/${encodeURIComponent(message.eventType)}/${encodeURIComponent(message.txnId)}`,
        message.body,
      );
    } else throw new Error(`Unsupported Matrix encryption request ${type}`);
    await this.machine.markRequestAsSent(
      request.id,
      request.type as MatrixCrypto.RequestType,
      JSON.stringify(response),
    );
  }

  private async flush(): Promise<void> {
    // Answering one request can queue another, such as a query after an upload.
    for (let round = 0; round < MAX_REQUEST_ROUNDS; round++) {
      const requests = await this.machine.outgoingRequests();
      if (requests.length === 0) return;
      for (const request of requests) await this.dispatch(request);
    }
  }

  /**
   * Publish this device and sign it with the bot's own identity. Clients that
   * exclude unverified devices would otherwise withhold room keys from the bot.
   */
  prepareDevice(password?: string): Promise<void> {
    return this.exclusive(async () => {
      const status = await this.machine.crossSigningStatus();
      if (status.hasMaster && status.hasSelfSigning && status.hasUserSigning) return this.flush();
      const userId = this.machine.userId.toString();
      const published = await this.client.json<{ master_keys?: Record<string, unknown> }>(
        "POST",
        "/v3/keys/query",
        { device_keys: { [userId]: [] } },
      );
      // Asked before publishing anything, so the token can still be used elsewhere.
      if (published.master_keys?.[userId] && !password)
        throw new MatrixIdentityExistsError();
      await this.flush();
      const requests = await this.machine.bootstrapCrossSigning(true);
      if (requests.uploadKeysReq) await this.dispatch(requests.uploadKeysReq);
      const keys = JSON.parse(requests.uploadSigningKeysReq) as Record<string, unknown>;
      try {
        await this.client.json("POST", "/v3/keys/device_signing/upload", keys);
      } catch (error) {
        if (!(error instanceof MatrixApiError) || error.status !== 401 || !error.authSession) throw error;
        if (!password) throw new MatrixIdentityExistsError();
        await this.client.json("POST", "/v3/keys/device_signing/upload", {
          ...keys,
          auth: {
            type: "m.login.password",
            session: error.authSession,
            identifier: { type: "m.id.user", user: userId },
            password,
          },
        });
      }
      await this.dispatch(requests.uploadSignaturesReq);
    });
  }

  receiveSync(sync: MatrixSyncCryptoInput): Promise<void> {
    return this.exclusive(async () => {
      const users = (ids: string[] | undefined) => (ids ?? []).map((id) => new this.sdk.UserId(id));
      await this.machine.receiveSyncChanges(
        JSON.stringify(sync.to_device?.events ?? []),
        new this.sdk.DeviceLists(users(sync.device_lists?.changed), users(sync.device_lists?.left)),
        sync.device_one_time_keys_count ?? {},
        sync.device_unused_fallback_key_types ?? [],
      );
      await this.flush();
    });
  }

  /** Returns the clear event, or null while its room key has not arrived. */
  decrypt(roomId: string, event: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    return this.exclusive(async () => {
      try {
        const decrypted = await this.machine.decryptRoomEvent(
          JSON.stringify({ ...event, room_id: roomId }),
          new this.sdk.RoomId(roomId),
        );
        // The homeserver chooses `sender`. Reject it when the encryption keys
        // belong to someone else, or it could speak as a linked person.
        if ((decrypted.shieldState(true)?.code as number | undefined) === MISMATCHED_SENDER) return null;
        return JSON.parse(decrypted.event) as Record<string, unknown>;
      } catch {
        return null;
      }
    });
  }

  encrypt(input: {
    roomId: string;
    memberIds: string[];
    eventType: string;
    content: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    return this.exclusive(async () => {
      const members = () => input.memberIds.map((id) => new this.sdk.UserId(id));
      const room = () => new this.sdk.RoomId(input.roomId);
      await this.machine.updateTrackedUsers(members());
      await this.flush();
      const claim = await this.machine.getMissingSessions(members());
      if (claim) await this.dispatch(claim);
      const shares = await this.machine.shareRoomKey(room(), members(), new this.sdk.EncryptionSettings());
      for (const share of shares) await this.dispatch(share);
      return JSON.parse(
        await this.machine.encryptRoomEvent(room(), input.eventType, JSON.stringify(input.content)),
      ) as Record<string, unknown>;
    });
  }

  encryptFile(data: Uint8Array): { data: Uint8Array; info: Record<string, unknown> } {
    const encrypted = this.sdk.Attachment.encrypt(data);
    const info = encrypted.mediaEncryptionInfo;
    if (!info) throw new Error("Matrix file encryption did not return a key");
    return { data: encrypted.encryptedData, info: JSON.parse(info) as Record<string, unknown> };
  }

  /** The library checks the file hash before returning any bytes. */
  decryptFile(data: Uint8Array, info: Record<string, unknown>): Uint8Array {
    return this.sdk.Attachment.decrypt(new this.sdk.EncryptedAttachment(data, JSON.stringify(info)));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.tail;
    this.closed = true;
    this.machine.close();
  }
}

/** This server cannot run the bot's encryption device until someone fixes it. */
export class MatrixDeviceError extends Error {}

/** The account already has an encryption identity that this device cannot sign with. */
export class MatrixIdentityExistsError extends MatrixDeviceError {
  readonly code = "chat_matrix_password_required";
  constructor() {
    super(
      "This Matrix account already has encryption set up. Enter its password once so Paperclip can verify this device, or use a new account for the bot.",
    );
    this.name = "MatrixIdentityExistsError";
  }
}
