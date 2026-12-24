import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import { isAgentStatusInvokable } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { chatEndpointsApi, type ChatEndpoint } from "@/api/chatEndpoints";
import { describeError } from "@/api/errors";
import { AgentSelect } from "@/components/AgentMultiSelect";
import { ChatSetupNavigation } from "@/components/chat/ChatSetupNavigation";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { useAccountIdentity } from "@/api/companies-query";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate, useSearchParams } from "@/lib/router";
import { cn } from "@/lib/utils";
import { isChatEndpointRepairing } from "../ChatEndpointSetup";
import { MatrixConnectStep } from "./MatrixConnectStep";
import { MatrixIdentityStep } from "./MatrixIdentityStep";
import { MATRIX_SETUP_LABELS, matrixSetupState } from "./setup-state";

export function MatrixSetup() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();
  const { userId } = useAccountIdentity();
  const endpointId = params.get("resume") ?? "";
  const [agentId, setAgentId] = useState(params.get("agentId") ?? "");
  const [viewedStep, setViewedStep] = useState<number | null>(null);

  useEffect(() => {
    setBreadcrumbs([{ label: "Plugins", href: "/apps" }, { label: "Connect Matrix" }]);
    return () => setBreadcrumbs([]);
  }, [setBreadcrumbs]);

  const agentsQuery = useQuery({
    queryKey: ["chat-endpoint-setup-agents", selectedCompanyId],
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });
  const endpointQuery = useQuery({
    queryKey: queryKeys.chatEndpoints.detail(endpointId),
    queryFn: () => chatEndpointsApi.get(endpointId),
    enabled: Boolean(endpointId),
  });
  const endpointView = useQueryView(endpointQuery);
  const endpoint = endpointId ? (endpointQuery.data ?? null) : null;
  const principalsQuery = useQuery({
    queryKey: queryKeys.chatEndpoints.principals(endpointId),
    queryFn: () => chatEndpointsApi.listPrincipals(endpointId),
    enabled: Boolean(endpoint?.providerAccountId),
  });
  const identityReady = (principalsQuery.data ?? []).some(
    (identity) => identity.status === "linked" && identity.paperclipUserId === userId,
  );

  const repairing = isChatEndpointRepairing(endpoint, endpointId, params.get("reconnect") === "1");
  const state = matrixSetupState({ endpoint, repairing, identityReady });
  const step = Math.min(viewedStep ?? state.availableStep, state.availableStep);
  const agentName =
    endpoint?.assignedAgentName ?? agentsQuery.data?.find((agent) => agent.id === agentId)?.name ?? "your agent";
  const exit = () => navigate("/apps");
  const save = (next: ChatEndpoint) => queryClient.setQueryData(queryKeys.chatEndpoints.detail(next.id), next);

  const create = useMutation({
    mutationFn: (_input: { exit: boolean }) =>
      chatEndpointsApi.create(selectedCompanyId!, { provider: "matrix", assignedAgentId: agentId }),
    onSuccess: (next, input) => {
      save(next);
      if (input.exit) return exit();
      const resumed = new URLSearchParams(params);
      resumed.set("resume", next.id);
      setParams(resumed, { replace: true });
      setViewedStep(null);
    },
    onError: (error) => pushToast({ title: "Couldn't start setup", body: describeError(error).body, tone: "error" }),
  });
  const finish = useMutation({
    mutationFn: () => chatEndpointsApi.finishSlackSetup(endpointId),
    onSuccess: (next) => {
      save(next);
      navigate(`/apps/chat/${next.id}/settings`);
    },
    onError: (error) => pushToast({ title: "Couldn't finish setup", body: describeError(error).body, tone: "error" }),
  });
  const testStatus = useQuery({
    queryKey: ["chat-endpoint-setup-test-status", endpointId],
    queryFn: () => chatEndpointsApi.setupTestStatus(endpointId),
    enabled: step === 3 && !state.complete,
    refetchInterval: 2_000,
  });

  if (endpointId && endpointView.kind === "error")
    return (
      <QueryErrorState
        size="page"
        error={endpointQuery.error}
        action="load this Matrix connection"
        onRetry={endpointView.retry}
        retrying={endpointView.isFetching}
      />
    );
  if (endpointId && !endpoint)
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Loading Matrix setup…
      </p>
    );

  return (
    <div className="max-w-2xl space-y-6 pb-12">
      <ChatSetupNavigation
        labels={[...MATRIX_SETUP_LABELS]}
        step={step}
        availableStep={state.availableStep}
        onSelect={setViewedStep}
      />
      {step === 0 && (
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">Choose an agent for Matrix</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Each agent uses its own Matrix account, and this choice is permanent. Add another connection for another agent.
            </p>
          </div>
          {endpoint ? (
            <Input aria-label="Assigned agent" value={agentName} readOnly />
          ) : (
            <AgentSelect
              agents={(agentsQuery.data ?? []).filter((agent) => isAgentStatusInvokable(agent.status))}
              value={agentId}
              onChange={setAgentId}
              placeholder="Choose an active agent"
              emptyMessage="No active agents are available."
            />
          )}
          <SetupWizardFooter
            disabled={create.isPending}
            onSaveExit={() => (!endpoint && agentId && selectedCompanyId ? create.mutate({ exit: true }) : exit())}
          >
            <Button
              disabled={(!endpoint && (!agentId || !selectedCompanyId)) || create.isPending}
              onClick={() => (endpoint ? setViewedStep(1) : create.mutate({ exit: false }))}
            >
              {create.isPending && <Loader2 className="size-4 animate-spin" />}
              Continue
            </Button>
          </SetupWizardFooter>
        </div>
      )}
      {step === 1 && endpoint && (
        <MatrixConnectStep
          endpoint={endpoint}
          agentName={agentName}
          connected={state.connected}
          repairing={repairing}
          onConnected={(next) => {
            save(next);
            if (params.has("reconnect")) {
              const connected = new URLSearchParams(params);
              connected.delete("reconnect");
              setParams(connected, { replace: true });
            }
            setViewedStep(null);
          }}
          onContinue={() => setViewedStep(2)}
          onSaveExit={exit}
        />
      )}
      {step === 2 && endpoint && (
        <MatrixIdentityStep
          endpointId={endpoint.id}
          botUserId={endpoint.botExternalId ?? ""}
          userId={userId ?? undefined}
          onContinue={() => setViewedStep(3)}
          onSaveExit={exit}
        />
      )}
      {step === 3 && endpoint && (
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">Add {agentName} to your space</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Invite the bot to a space and it joins the rooms in it, including encrypted ones. You can also do this later.
            </p>
          </div>
          <ol className="list-decimal space-y-2.5 pl-5 text-sm">
            <li>
              In Matrix, invite{" "}
              <span className={cn("font-mono", ANALYTICS_MASK_CLASS)}>{endpoint.botExternalId}</span> to your space.
              Everyone linked in Paperclip can use the agent in its rooms.
            </li>
            <li>
              Invite the bot separately to any room that only accepts invited people. Room settings let you open it to
              space members instead.
            </li>
            <li>
              In a room, mention {agentName} with a request, or message the bot directly. Replies in the thread don&apos;t
              need a mention.
            </li>
          </ol>
          {state.complete || testStatus.data?.messageReceivedAt ? (
            <p role="status" className="flex items-center gap-2 text-sm">
              <CheckCircle2 className="size-4 text-(--status-task-done)" />
              {state.complete ? "This Matrix connection is ready to use." : "Message received. Your connection is working."}
            </p>
          ) : (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Waiting for a message. You can finish setup at any time.
            </p>
          )}
          <SetupWizardFooter disabled={finish.isPending} onSaveExit={exit}>
            <Button
              disabled={finish.isPending}
              onClick={() => (state.complete ? navigate(`/apps/chat/${endpoint.id}/settings`) : finish.mutate())}
            >
              {finish.isPending && <Loader2 className="size-4 animate-spin" />}
              Finish setup
            </Button>
          </SetupWizardFooter>
        </div>
      )}
    </div>
  );
}
