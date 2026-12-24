import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { unprocessable } from "../../../errors.js";
import { redactSensitiveText } from "../../../redaction.js";
import type { ChatSdkStatePersistence } from "../../chat-sdk-state.js";
import type { EndpointRow, VerifiedProviderIdentity } from "../runtime-types.js";
import { isMatrixAuthFailure, MatrixApiError, MatrixClient } from "./client.js";
import { MatrixCryptoSession, MatrixDeviceError, MatrixIdentityExistsError, matrixEndpointStorePath, matrixStorePath } from "./crypto.js";
import { serverName } from "./events.js";
import { MatrixState } from "./state.js";

const DEVICE_KEY = "device-identity";
type DeviceIdentity = { deviceId: string; key: string };
type Credentials = Record<string, string>;

function describe(error: unknown): string {
  if (isMatrixAuthFailure(error)) return "The Matrix homeserver did not accept this access token.";
  return redactSensitiveText(error instanceof Error ? error.message : String(error));
}

function clientFor(credentials: Credentials, allowPrivateNetwork: boolean): MatrixClient {
  return new MatrixClient({
    homeserverUrl: credentials.homeserverUrl ?? "",
    accessToken: credentials.accessToken ?? "",
    allowPrivateNetwork,
  });
}

export async function verifyMatrixCredentials(
  credentials: Credentials,
  allowPrivateNetwork: boolean,
): Promise<VerifiedProviderIdentity> {
  try {
    const account = await clientFor(credentials, allowPrivateNetwork).whoami();
    const homeserver = serverName(account.user_id);
    if (!homeserver || account.is_guest) throw new Error("Use a full Matrix account for the bot, not a guest account.");
    if (!account.device_id)
      throw new Error("This access token has no device, so it cannot read encrypted rooms. Sign in as the bot to get a new token.");
    return {
      providerAccountId: homeserver,
      providerAccountLabel: homeserver,
      botExternalId: account.user_id,
      botUsername: account.user_id,
      botLabel: account.user_id.slice(1).split(":")[0],
    };
  } catch (error) {
    throw unprocessable(describe(error), { code: "chat_provider_credentials_invalid" });
  }
}

/**
 * Open the local key store of the bot's device and publish the device. The
 * password is needed only when the account already has an encryption identity.
 */
export async function openMatrixDevice(input: {
  companyId: string;
  endpointId: string;
  client: MatrixClient;
  state: MatrixState;
  userId: string;
  deviceId: string;
  storeKey: string;
  password?: string;
}): Promise<MatrixCryptoSession> {
  const session = await MatrixCryptoSession.open({ ...input, storePath: matrixStorePath(input) });
  try {
    // A device's keys live in one local store. An empty store on another host
    // would publish new keys under the same device and break every session.
    const known = await input.state.read<DeviceIdentity>(DEVICE_KEY);
    if (known?.deviceId === input.deviceId && known.key !== session.identityKey)
      throw new MatrixDeviceError(
        "This server does not have the encryption keys for the Matrix bot's device. Restore Paperclip's data directory, or reconnect the bot with a new access token.",
      );
    if (known?.deviceId !== input.deviceId) {
      // Two apps sharing one device would overwrite each other's keys.
      const published = await session.publishedDeviceKey();
      if (published && published !== session.identityKey)
        throw new MatrixDeviceError(
          "This access token's session already has encryption keys from another Matrix app, such as Element, or from an earlier connection. Create a new access token for Paperclip, then try again.",
        );
    }
    await session.prepareDevice(input.password);
    if (known?.deviceId !== input.deviceId)
      await input.state.write<DeviceIdentity>(DEVICE_KEY, { deviceId: input.deviceId, key: session.identityKey });
    return session;
  } catch (error) {
    await session.close();
    throw error;
  }
}

/**
 * Set up the encryption device before its credentials are saved. The returned
 * credentials never include the password.
 */
export async function prepareMatrixDevice(
  endpoint: Pick<EndpointRow, "companyId" | "id">,
  { password, ...credentials }: Credentials,
  options: { allowPrivateNetwork: boolean; persistence: ChatSdkStatePersistence },
): Promise<Credentials> {
  try {
    const client = clientFor(credentials, options.allowPrivateNetwork);
    const account = await client.whoami();
    const deviceId = account.device_id ?? "";
    // A running connection already has this device's store open.
    if (credentials.storeKey && credentials.deviceId === deviceId) return credentials;
    // Derived from the token, so an interrupted first attempt can be repeated.
    const storeKey = createHash("sha256").update(`paperclip-matrix-store:${credentials.accessToken}`).digest("base64url");
    const session = await openMatrixDevice({
      companyId: endpoint.companyId,
      endpointId: endpoint.id,
      client,
      state: new MatrixState({ companyId: endpoint.companyId, endpointId: endpoint.id }, options.persistence),
      userId: account.user_id,
      deviceId,
      storeKey,
      password,
    });
    await session.close();
    return { ...credentials, homeserverUrl: client.homeserverUrl, deviceId, storeKey };
  } catch (error) {
    if (error instanceof MatrixIdentityExistsError) throw unprocessable(error.message, { code: error.code });
    if (password && error instanceof MatrixApiError && error.code === "M_FORBIDDEN")
      throw unprocessable("The homeserver did not accept the bot's password.", { code: "chat_matrix_password_required" });
    throw unprocessable(describe(error), { code: "chat_matrix_device_failed" });
  }
}

/** Remove the local encryption keys of a removed connection. */
export async function deleteMatrixKeys(endpoint: Pick<EndpointRow, "companyId" | "id">): Promise<void> {
  await rm(matrixEndpointStorePath({ companyId: endpoint.companyId, endpointId: endpoint.id }), {
    recursive: true,
    force: true,
  });
}
