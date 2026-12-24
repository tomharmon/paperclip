import type { Author, Message } from "chat";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { chatActions, chatConversations, chatExternalPrincipals, chatPublications, issues } from "@paperclipai/db";
import type { AskUserQuestionsInteraction, IssueThreadInteraction } from "@paperclipai/shared";
import { forbidden, HttpError } from "../../../errors.js";
import { logActivity } from "../../activity-log.js";
import { projectSafeChatPublicationText } from "../../chat-publication-projection.js";
import { connectionIntentService } from "../../connection-intents.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../../issue-assignment-wakeup.js";
import { issueThreadInteractionService } from "../../issue-thread-interactions.js";
import { validateNativeQuestionResponseInput } from "../../native-runtime/native-question-bridge.js";
import type { DbTransaction, EndpointRow, LifecycleRuntimeFence, RuntimeContext } from "../runtime-types.js";
import { MatrixChatAdapter } from "./adapter.js";
import { isRecord, relatedEventId, text, type MatrixEvent } from "./events.js";
import { MATRIX_INTERACTION_KIND, matrixAnswerResult, parseMatrixReply, type MatrixInteractionBinding } from "./interactions.js";
import { parseMatrixThreadId } from "./thread-id.js";

export type MatrixInteractionResponsesOptions = {
  ensurePrincipal: (
    endpoint: EndpointRow,
    author: Author,
    raw?: unknown,
  ) => Promise<{
    principal: Pick<typeof chatExternalPrincipals.$inferSelect, "id" | "kind" | "isBot">;
    userId: string | null;
    linkedDenied: boolean;
  }>;
  requireCurrentExternalActionAuthorization: (
    tx: DbTransaction,
    input: {
      conversationId: string;
      endpointId: string;
      expectedUserId: string;
      principalId: string;
      runtimeContext: LifecycleRuntimeFence;
    },
  ) => Promise<void>;
  isExternalActionAuthorizationChange: (error: unknown) => boolean;
  scheduleMessageProcessing: (task: () => Promise<void>) => void;
  processPendingPublications: () => Promise<unknown>;
  questionResponses: { deliver: (interactionId: string) => Promise<unknown> };
  redactError: (error: unknown) => string;
  heartbeat?: IssueAssignmentWakeupDeps;
};

/** The message a person explicitly replied to, ignoring automatic thread fallbacks. */
function repliedToEventId(event: MatrixEvent): string | null {
  const relation = event.content["m.relates_to"];
  if (!isRecord(relation) || relation.is_falling_back === true || !isRecord(relation["m.in_reply_to"])) return null;
  return text(relation["m.in_reply_to"].event_id);
}

/** "Paperclip: 2" in a room answers with "2". */
function withoutMention(message: Message<MatrixEvent>, botUserId: string): string {
  const body = message.text.trim();
  if (!message.isMention) return body;
  if (body.startsWith(botUserId)) return body.slice(botUserId.length).replace(/^[\s:,]+/, "");
  return body.replace(/^@?[^\n:]{1,100}:\s+/, "");
}

export function createMatrixInteractionResponses(db: Db, options: MatrixInteractionResponsesOptions) {
  /** Returns true when the message was an answer and must not start new work. */
  return async function answerMatrixInteraction(
    endpoint: EndpointRow,
    message: Message<MatrixEvent>,
    context: RuntimeContext,
  ): Promise<boolean> {
    const adapter = context.endpointRuntime?.getProviderAdapter();
    if (!(adapter instanceof MatrixChatAdapter)) throw new Error("Matrix adapter is unavailable");
    const [handled] = await db
      .select({ id: chatActions.id })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, endpoint.companyId),
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, MATRIX_INTERACTION_KIND),
          eq(chatActions.status, "processed"),
          sql`${chatActions.result}->>'eventId' = ${message.id}`,
        ),
      )
      .limit(1);
    if (handled) return true;

    const replyTo = repliedToEventId(message.raw);
    const threadRoot = relatedEventId(message.raw.content, "m.thread");
    const targets = [replyTo, threadRoot].filter((id): id is string => id !== null);
    const pending = await db
      .select({ action: chatActions, conversation: chatConversations, publication: chatPublications })
      .from(chatActions)
      .innerJoin(chatConversations, eq(chatConversations.id, chatActions.conversationId))
      .innerJoin(chatPublications, sql`${chatPublications.id}::text = ${chatActions.payload}->>'publicationId'`)
      .where(
        and(
          eq(chatActions.companyId, endpoint.companyId),
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, MATRIX_INTERACTION_KIND),
          eq(chatActions.status, "issued"),
          eq(chatPublications.companyId, endpoint.companyId),
          eq(chatPublications.endpointId, endpoint.id),
          eq(chatPublications.state, "published"),
          inArray(chatConversations.state, ["active", "waiting"]),
          or(
            eq(chatConversations.externalThreadId, message.threadId),
            targets.length ? inArray(chatPublications.providerMessageId, targets) : undefined,
          ),
        ),
      )
      .orderBy(desc(chatActions.createdAt))
      .limit(20);
    const isTarget = (row: (typeof pending)[number]) => targets.includes(row.publication.providerMessageId ?? "");
    const match = pending.find(isTarget) ?? pending[0];
    if (!match) return false;
    const { action, conversation } = match;
    // A thread identifier names its room, so an answer cannot cross rooms.
    if (parseMatrixThreadId(conversation.externalThreadId)?.roomId !== parseMatrixThreadId(message.threadId)?.roomId) return false;
    const binding = action.payload as unknown as MatrixInteractionBinding;
    if (
      binding.version !== 1 ||
      binding.sessionGeneration !== conversation.sessionGeneration ||
      !(Date.parse(binding.expiresAt) > Date.now())
    )
      return false;
    const interactions = issueThreadInteractionService(db);
    const interaction = (await interactions.listForIssue(conversation.issueId)).find((item) => item.id === binding.interactionId);
    if (
      !interaction ||
      interaction.status !== "pending" ||
      interaction.companyId !== endpoint.companyId ||
      interaction.createdByAgentId !== endpoint.assignedAgentId
    )
      return false;
    const direct = conversation.isDirectMessage || (replyTo !== null && replyTo === match.publication.providerMessageId);
    const decision = parseMatrixReply(interaction, withoutMention(message, adapter.botUserId), direct);
    if (!decision) return false;

    const { principal, userId, linkedDenied } = await options.ensurePrincipal(endpoint, message.author, message.raw);
    // An unlinked person's reply follows the ordinary path, which asks them to link.
    if (!userId || linkedDenied || principal.kind !== "user" || principal.isBot) return false;
    const authorization = {
      conversationId: conversation.id,
      endpointId: endpoint.id,
      expectedUserId: userId,
      principalId: principal.id,
      runtimeContext: context,
    };
    const notice = async (body: string) => {
      await adapter.publish(message.threadId, `answer-notice:${message.id}`, { markdown: projectSafeChatPublicationText(body) });
      return true;
    };
    try {
      await db.transaction((tx) => options.requireCurrentExternalActionAuthorization(tx, authorization));
      if (decision.type === "invalid") return await notice(decision.message);
      const [issue] = await db
        .select()
        .from(issues)
        .where(and(eq(issues.companyId, endpoint.companyId), eq(issues.id, conversation.issueId)));
      if (!issue) return false;
      const mutation = {
        beforeResolveInTransaction: async (tx: DbTransaction) => {
          await options.requireCurrentExternalActionAuthorization(tx, authorization);
          const [current] = await tx
            .select({ sessionGeneration: chatConversations.sessionGeneration })
            .from(chatConversations)
            .where(eq(chatConversations.id, conversation.id));
          if (current?.sessionGeneration !== binding.sessionGeneration) throw forbidden("This question is no longer current");
        },
        afterResolveInTransaction: async (tx: DbTransaction, resolved: IssueThreadInteraction) => {
          const claimed = await tx
            .update(chatActions)
            .set({
              principalId: principal.id,
              status: "processed",
              result: {
                ...(resolved.kind === "ask_user_questions"
                  ? matrixAnswerResult(resolved as AskUserQuestionsInteraction)
                  : { code: "matrix_confirmation_resolved", interactionId: resolved.id }),
                interactionStatus: resolved.status,
                // The sync can repeat a batch after a crash.
                eventId: message.id,
              },
              updatedAt: new Date(),
            })
            .where(and(eq(chatActions.id, action.id), eq(chatActions.status, "issued")))
            .returning({ id: chatActions.id });
          if (!claimed.length) throw forbidden("This question has already been answered");
          await logActivity(tx as unknown as Db, {
            companyId: endpoint.companyId,
            actorType: "user",
            actorId: userId,
            action: `issue.thread_interaction_${decision.type === "answers" ? "answered" : decision.type === "accept" ? "accepted" : "rejected"}`,
            entityType: "issue",
            entityId: issue.id,
            details: {
              source: "external_chat",
              provider: endpoint.provider,
              endpointId: endpoint.id,
              conversationId: conversation.id,
              interactionId: resolved.id,
            },
          });
        },
      };
      if (decision.type === "answers") {
        await validateNativeQuestionResponseInput(interaction as AskUserQuestionsInteraction, { answers: decision.answers });
        const answered = await interactions.answerQuestions(issue, interaction.id, { answers: decision.answers }, { userId }, mutation);
        options.scheduleMessageProcessing(async () => {
          await options.questionResponses.deliver(answered.id);
          await options.processPendingPublications();
        });
        return true;
      }
      if (interaction.kind === "connection_intent")
        await connectionIntentService(db).decline(interaction.id, userId, undefined, { mutationOptions: mutation });
      else if (decision.type === "reject")
        await interactions.rejectInteraction(issue, interaction.id, { reason: decision.reason }, { userId }, mutation);
      else {
        const { type: _type, ...selection } = decision;
        const accepted = await interactions.acceptInteraction(issue, interaction.id, selection, { userId }, mutation);
        if (options.heartbeat)
          for (const created of accepted.createdIssues)
            await queueIssueAssignmentWakeup({
              heartbeat: options.heartbeat,
              issue: created,
              reason: "issue_assigned",
              mutation: "interaction_accept",
              contextSource: "issue.interaction.accept",
              requestedByActorType: "user",
              requestedByActorId: userId,
            });
      }
      options.scheduleMessageProcessing(async () => {
        await options.processPendingPublications();
      });
      return true;
    } catch (error) {
      if (options.isExternalActionAuthorizationChange(error)) return false;
      if (error instanceof HttpError && error.status === 422) return notice(options.redactError(error));
      // Someone else answered first, or the question was withdrawn meanwhile.
      if (error instanceof HttpError && [403, 404, 409].includes(error.status)) return notice("This question is no longer open.");
      throw error;
    }
  };
}
