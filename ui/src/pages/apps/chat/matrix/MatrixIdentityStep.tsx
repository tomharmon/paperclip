import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { describeError } from "@/api/errors";
import { useQueryView } from "@/components/QueryView";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { matrixUserLink } from "./setup-state";

export function MatrixIdentityStep({
  endpointId,
  botUserId,
  userId,
  onContinue,
  onSaveExit,
}: {
  endpointId: string;
  botUserId: string;
  /** The signed-in Paperclip user. */
  userId: string | undefined;
  onContinue: () => void;
  onSaveExit: () => void;
}) {
  const client = useQueryClient();
  const principalsKey = queryKeys.chatEndpoints.principals(endpointId);
  const identities = useQuery({
    queryKey: principalsKey,
    queryFn: () => chatEndpointsApi.listPrincipals(endpointId),
    refetchInterval: 2_000,
  });
  const view = useQueryView(identities);
  const people = identities.data ?? [];
  const linked = people.some((person) => person.status === "linked" && person.paperclipUserId === userId);
  const link = useMutation({
    mutationFn: async (principalId: string) => {
      const { confirmationUrl } = await chatEndpointsApi.createLinkIntent(endpointId, principalId);
      const token = new URL(confirmationUrl, window.location.origin).searchParams.get("token");
      if (!token) throw new Error("Could not create the account confirmation. Try again.");
      await chatEndpointsApi.confirmIdentityLink(token);
    },
    onSuccess: () => client.invalidateQueries({ queryKey: principalsKey }),
  });

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold">Connect your Matrix account</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Send the bot one message so Paperclip can recognize you. This message won&apos;t start any work.
        </p>
      </div>
      <ol className="list-decimal space-y-2.5 pl-5 text-sm">
        <li>
          In Matrix, start a direct chat with{" "}
          <a
            href={matrixUserLink(botUserId)}
            target="_blank"
            rel="noopener noreferrer"
            className={cn("font-mono underline underline-offset-4", ANALYTICS_MASK_CLASS)}
          >
            {botUserId}
          </a>
          .
        </li>
        <li>Wait until the bot joins, then send “hello”.</li>
        <li>Choose your account below.</li>
      </ol>

      {view.kind === "error" ? (
        <p role="alert" className="text-sm text-destructive">
          Couldn&apos;t check for your Matrix account. We&apos;ll keep trying.
        </p>
      ) : people.length === 0 ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Waiting for your message…
        </p>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Only choose an account that belongs to you. Its messages will use your Paperclip permissions.
          </p>
          <ul className="divide-y divide-border border-y border-border">
            {people.map((person) => (
              <li key={person.principalId} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className={cn("min-w-0", ANALYTICS_MASK_CLASS)}>
                  <p className="text-sm font-medium">{person.externalLabel}</p>
                  <p className="break-all text-xs text-muted-foreground">{person.externalDetail}</p>
                </div>
                {person.status !== "linked" ? (
                  <Button
                    variant="outline"
                    disabled={!userId || link.isPending}
                    onClick={() => link.mutate(person.principalId)}
                    aria-label={`Link ${person.externalLabel} to my Paperclip account`}
                  >
                    {link.isPending && link.variables === person.principalId && (
                      <Loader2 className="size-4 animate-spin" />
                    )}
                    This is me
                  </Button>
                ) : person.paperclipUserId === userId ? (
                  <p role="status" className="flex items-center gap-2 text-sm">
                    <CheckCircle2 className="size-4 text-(--status-task-done)" />
                    Linked to you
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Linked to {person.paperclipUserLabel ?? "another Paperclip account"}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {link.error && (
        <p role="alert" className="text-sm text-destructive">
          {describeError(link.error).body}
        </p>
      )}
      <SetupWizardFooter onSaveExit={onSaveExit} disabled={link.isPending}>
        <Button disabled={!linked} onClick={onContinue}>
          Continue
        </Button>
      </SetupWizardFooter>
    </div>
  );
}
