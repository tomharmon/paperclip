import {
  guardedRemoteHttpFetch,
  type GuardedRemoteHttpFetchOptions,
} from "../../remote-http-fetch.js";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_JSON_BYTES = 32 * 1024 * 1024;

export class MatrixApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
    /** Interactive-auth session returned with a 401 challenge. */
    readonly authSession?: string,
  ) {
    super(message);
    this.name = "MatrixApiError";
  }
}

/** The homeserver no longer accepts this token; retrying cannot help. */
export function isMatrixAuthFailure(error: unknown): boolean {
  return (
    error instanceof MatrixApiError &&
    (error.code === "M_UNKNOWN_TOKEN" ||
      error.code === "M_MISSING_TOKEN" ||
      error.code === "M_USER_DEACTIVATED")
  );
}

export interface MatrixClientOptions {
  homeserverUrl: string;
  accessToken: string;
  /** Self-hosted instances may reach a homeserver on their own network. */
  allowPrivateNetwork: boolean;
  fetchImpl?: (
    url: URL,
    init: RequestInit,
    options: GuardedRemoteHttpFetchOptions,
  ) => Promise<Response>;
}

type RequestOptions = {
  query?: Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
};

/** Accept a bare origin, or a homeserver mounted under a path prefix. */
export function normalizeHomeserverUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter the homeserver address as a full URL, such as https://matrix.example.com");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("The Matrix homeserver address must use http or https");
  if (url.username || url.password || url.search || url.hash)
    throw new Error("The Matrix homeserver address must not contain credentials, a query, or a fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export class MatrixClient {
  readonly homeserverUrl: string;

  constructor(private readonly options: MatrixClientOptions) {
    this.homeserverUrl = normalizeHomeserverUrl(options.homeserverUrl);
  }

  private async send(
    method: string,
    path: string,
    init: { body?: BodyInit; contentType?: string },
    options: RequestOptions,
  ): Promise<Response> {
    const url = new URL(`${this.homeserverUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {}))
      if (value !== undefined) url.searchParams.set(key, value);
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await (this.options.fetchImpl ?? guardedRemoteHttpFetch)(
      url,
      {
        method,
        // A redirect could carry the bot token to another origin.
        redirect: "manual",
        headers: {
          authorization: `Bearer ${this.options.accessToken}`,
          ...(init.contentType ? { "content-type": init.contentType } : {}),
        },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      },
      {
        allowPrivateNetwork: this.options.allowPrivateNetwork,
        responseTimeoutMs: timeoutMs,
        error: (message, code) =>
          new MatrixApiError(0, code, message.replaceAll("Remote MCP connection", "Matrix homeserver")),
      },
    ).catch((cause: unknown) => {
      if (cause instanceof MatrixApiError) throw cause;
      throw Object.assign(new MatrixApiError(0, "M_NETWORK", "The Matrix homeserver could not be reached"), { cause });
    });
    if (response.ok) return response;
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const retryHeader = Number(response.headers.get("retry-after"));
    const retryAfterMs =
      Number.isFinite(retryHeader) && retryHeader > 0
        ? retryHeader * 1_000
        : typeof body.retry_after_ms === "number"
          ? body.retry_after_ms
          : undefined;
    throw new MatrixApiError(
      response.status,
      typeof body.errcode === "string" ? body.errcode : `HTTP_${response.status}`,
      typeof body.error === "string"
        ? body.error.slice(0, 500)
        : `Matrix homeserver returned HTTP ${response.status}`,
      retryAfterMs,
      typeof body.session === "string" ? body.session : undefined,
    );
  }

  async json<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<T> {
    const response = await this.send(
      method,
      `/_matrix/client${path}`,
      body === undefined
        ? {}
        : {
            body: typeof body === "string" ? body : JSON.stringify(body),
            contentType: "application/json",
          },
      options,
    );
    const bytes = await readBounded(response, MAX_JSON_BYTES);
    return JSON.parse(Buffer.from(bytes).toString("utf8")) as T;
  }

  whoami() {
    return this.json<{ user_id: string; device_id?: string; is_guest?: boolean }>(
      "GET",
      "/v3/account/whoami",
    );
  }

  async upload(data: Uint8Array, contentType: string): Promise<string> {
    const response = await this.send(
      "POST",
      "/_matrix/media/v3/upload",
      { body: Buffer.from(data), contentType },
      { timeoutMs: 120_000 },
    );
    const { content_uri } = (await response.json()) as { content_uri?: string };
    if (!content_uri) throw new Error("Matrix homeserver did not return an uploaded file address");
    return content_uri;
  }

  async download(contentUri: string, maxBytes: number): Promise<Uint8Array> {
    const media = parseContentUri(contentUri);
    if (!media) throw new Error("Matrix attachment address is invalid");
    const response = await this.send(
      "GET",
      `/_matrix/client/v1/media/download/${encodeURIComponent(media.server)}/${encodeURIComponent(media.id)}`,
      {},
      { timeoutMs: 120_000 },
    );
    return readBounded(response, maxBytes);
  }
}

export function parseContentUri(value: string): { server: string; id: string } | null {
  const match = /^mxc:\/\/([A-Za-z0-9.:[\]-]{1,255})\/([A-Za-z0-9_-]{1,255})$/.exec(value);
  return match ? { server: match[1]!, id: match[2]! } : null;
}

async function readBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Matrix response exceeds the size limit");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Matrix response exceeds the size limit");
    }
    chunks.push(value);
  }
}
