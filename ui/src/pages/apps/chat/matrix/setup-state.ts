import type { ChatEndpoint } from "@/api/chatEndpoints";
import { ApiError } from "@/api/client";

export const MATRIX_SETUP_LABELS = ["Choose agent", "Connect bot", "Connect your Matrix account", "Try it"] as const;

export function matrixSetupState(input: { endpoint: ChatEndpoint | null; repairing: boolean; identityReady: boolean }) {
  const { endpoint, repairing, identityReady } = input;
  const step = endpoint?.setup?.step;
  const connected = !repairing && Boolean(endpoint?.providerAccountId) && (step === "test" || step === "complete");
  const complete = connected && step === "complete";
  const availableStep = !endpoint ? 0 : !connected ? 1 : complete || identityReady ? 3 : 2;
  return { connected, complete, availableStep };
}

/** Matrix shows people as @name:server. */
export function matrixUserLink(userId: string): string {
  return `https://matrix.to/#/${encodeURIComponent(userId)}`;
}

/** Accepts `matrix.example.com` as well as a full address. */
export function homeserverAddress(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return url.origin;
  } catch {
    return null;
  }
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Signs in as the bot in a session of its own, so no other app shares its keys. */
export function matrixLoginCommand(homeserver: string | null): string {
  const url = `${homeserver ?? "https://matrix.example.com"}/_matrix/client/v3/login`;
  const body = JSON.stringify({
    type: "m.login.password",
    identifier: { type: "m.id.user", user: "BOT_USERNAME" },
    password: "BOT_PASSWORD",
    initial_device_display_name: "Paperclip",
  });
  return `curl -X POST ${quote(url)} -d ${quote(body)}`;
}

export function matrixPasswordRequired(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const body = error.body as { details?: { code?: unknown } } | null;
  return body?.details?.code === "chat_matrix_password_required";
}
