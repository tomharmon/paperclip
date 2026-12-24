import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { chatEndpointResources, chatEndpoints, toolConnections } from "@paperclipai/db";
import type { ChatProviderLifecycleEffect } from "../../chat-provider-lifecycle.js";
import { notifyChatReceiver } from "../runtime/receiver-work-notifications.js";
import type { DbTransaction, EndpointRow, RuntimeContext } from "../runtime-types.js";
import type { MatrixReceiverCallbacks } from "./adapter.js";
import { matrixRoomLink } from "./thread-id.js";

/** Record that the bot gained or lost a room. */
export async function applyMatrixRoomAccess(
  db: Db,
  endpoint: EndpointRow,
  access: Parameters<MatrixReceiverCallbacks["onRoomAccess"]>[0],
  apply: (endpoint: EndpointRow, effects: ChatProviderLifecycleEffect[]) => Promise<void>,
): Promise<void> {
  await apply(endpoint, [
    {
      kind: "resource",
      provider: "matrix",
      providerEventId: `room:${access.roomId}:${access.revision}`,
      providerResourceId: access.roomId,
      ...(access.parentSpaceId ? { parentProviderResourceId: access.parentSpaceId } : {}),
      resourceType: "channel",
      label: access.label,
      providerUrl: matrixRoomLink(access.roomId),
      availability: access.availability,
      metadata: access.reason ? { matrixReason: access.reason } : {},
    },
  ]);
  const [saved] = await db
    .select({ availability: chatEndpointResources.availability })
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.companyId, endpoint.companyId),
        eq(chatEndpointResources.endpointId, endpoint.id),
        eq(chatEndpointResources.type, "channel"),
        eq(chatEndpointResources.providerResourceId, access.roomId),
      ),
    );
  // A reconnect can supersede this update; the next owner must report it again.
  if (saved?.availability !== access.availability) throw new Error("Matrix room access was not saved");
}

const ROOM_DETAILS: Record<string, string> = {
  invite_required: "Invite the bot to this room to connect it",
  join_failed: "The bot could not join this room",
  removed: "The bot is no longer in this room",
};

/** What the operator should do about a room the bot cannot use. */
export function matrixResourceDetail(resource: { availability: string; metadata: Record<string, unknown> | null }): string | null {
  if (resource.availability === "available") return null;
  return ROOM_DETAILS[String(resource.metadata?.matrixReason)] ?? null;
}

/** The access token stopped working, so retrying cannot help. */
export async function handleMatrixFatalError(
  db: Db,
  input: {
    endpointId: string;
    message: string;
    context: RuntimeContext;
    runtimeCallbackEndpoint: (
      tx: DbTransaction,
      endpointId: string,
      context: RuntimeContext,
      allowedStatuses: Array<EndpointRow["status"]>,
    ) => Promise<EndpointRow | null>;
    invalidateRuntime: (endpointId: string, expectedContext?: RuntimeContext) => Promise<boolean>;
  },
): Promise<void> {
  const { message, context } = input;
  const recorded = await db.transaction(async (tx) => {
    const endpoint = await input.runtimeCallbackEndpoint(tx, input.endpointId, context, [
      "verifying",
      "active",
      "attention",
    ]);
    if (!endpoint) return false;
    await notifyChatReceiver(tx, endpoint);
    const generation = JSON.stringify({ runtimeGeneration: context.generation + 1 });
    await tx
      .update(chatEndpoints)
      .set({
        status: "attention",
        healthMessage: message,
        lastError: message,
        setup: sql`${chatEndpoints.setup} || ${generation}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(chatEndpoints.id, endpoint.id));
    await tx
      .update(toolConnections)
      .set({
        status: "disabled",
        enabled: false,
        healthStatus: "failed",
        healthMessage: message,
        lastError: message,
        updatedAt: new Date(),
      })
      .where(eq(toolConnections.id, endpoint.connectionId));
    return true;
  });
  // Not awaited: stopping the runtime waits for the sync loop that called this.
  if (recorded) void input.invalidateRuntime(input.endpointId, context).catch(() => undefined);
}
