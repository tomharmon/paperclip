/**
 * `matrix:d:<room>` for direct messages and `matrix:r:<room>` for rooms, with an
 * optional thread root. Matrix identifiers contain colons, so each is encoded.
 */
export interface MatrixThread {
  roomId: string;
  isDirect: boolean;
  rootEventId?: string;
}

const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const decode = (value: string) => Buffer.from(value, "base64url").toString("utf8");

export function matrixThreadId(thread: MatrixThread): string {
  const room = `matrix:${thread.isDirect ? "d" : "r"}:${encode(thread.roomId)}`;
  return thread.rootEventId ? `${room}:${encode(thread.rootEventId)}` : room;
}

export function parseMatrixThreadId(threadId: string): MatrixThread | null {
  const match = /^matrix:([dr]):([\w-]+)(?::([\w-]+))?$/.exec(threadId);
  if (!match) return null;
  const roomId = decode(match[2]!);
  if (!roomId.startsWith("!")) return null;
  return {
    roomId,
    isDirect: match[1] === "d",
    ...(match[3] ? { rootEventId: decode(match[3]) } : {}),
  };
}

export function matrixRoomLink(roomId: string, eventId?: string): string {
  return `https://matrix.to/#/${encodeURIComponent(roomId)}${eventId ? `/${encodeURIComponent(eventId)}` : ""}`;
}
