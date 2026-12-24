export type MatrixEvent = {
  event_id: string;
  type: string;
  sender: string;
  origin_server_ts: number;
  state_key?: string;
  redacts?: string;
  room_id?: string;
  unsigned?: { prev_content?: Record<string, unknown> };
  /** Set by Paperclip after end-to-end decryption, never by the homeserver. */
  decrypted?: true;
  content: Record<string, unknown>;
};

export interface MatrixSyncResponse {
  next_batch: string;
  rooms?: {
    join?: Record<
      string,
      {
        state?: { events?: MatrixEvent[] };
        timeline?: { events?: MatrixEvent[]; limited?: boolean; prev_batch?: string };
      }
    >;
    invite?: Record<string, { invite_state?: { events?: MatrixEvent[] } }>;
    leave?: Record<string, unknown>;
  };
  to_device?: { events?: unknown[] };
  device_lists?: { changed?: string[]; left?: string[] };
  device_one_time_keys_count?: Record<string, number>;
  device_unused_fallback_key_types?: string[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function serverName(userId: string): string | null {
  const separator = userId.indexOf(":");
  return userId.startsWith("@") && separator > 1 ? userId.slice(separator + 1).toLowerCase() : null;
}

/** The message a relation points at, by relation type. */
export function relatedEventId(content: Record<string, unknown>, relType: string): string | null {
  const relation = content["m.relates_to"];
  return isRecord(relation) && relation.rel_type === relType ? text(relation.event_id) : null;
}
