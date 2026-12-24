import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Copy, Loader2 } from "lucide-react";
import { chatEndpointsApi, type ChatEndpoint } from "@/api/chatEndpoints";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { copyTextToClipboard } from "@/lib/clipboard";
import { sanitizedSetupErrorMessage } from "../chat-setup-error";
import { homeserverAddress, matrixLoginCommand, matrixPasswordRequired } from "./setup-state";

export function MatrixConnectStep({
  endpoint,
  agentName,
  connected,
  repairing,
  onConnected,
  onContinue,
  onSaveExit,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
  connected: boolean;
  repairing: boolean;
  onConnected: (endpoint: ChatEndpoint) => void;
  onContinue: () => void;
  onSaveExit: () => void;
}) {
  const [homeserver, setHomeserver] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [password, setPassword] = useState("");
  const [askPassword, setAskPassword] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const saved = Boolean(endpoint.botExternalId);
  const address = homeserverAddress(homeserver);
  const entered = Boolean(homeserver.trim() || accessToken.trim());
  const command = matrixLoginCommand(address);

  const connect = useMutation({
    mutationFn: (credentials: Record<string, string> | undefined) =>
      chatEndpointsApi.setup(endpoint.id, { action: saved ? "reconnect" : "configure", credentials }),
    onSuccess: (next) => {
      setAccessToken("");
      setPassword("");
      onConnected(next);
    },
    onError: (error) => {
      if (matrixPasswordRequired(error)) setAskPassword(true);
    },
  });
  const keepConnection = connected && !entered;

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (keepConnection) return onContinue();
        connect.mutate(
          entered && address
            ? { homeserverUrl: address, accessToken: accessToken.trim(), ...(askPassword && password ? { password } : {}) }
            : undefined,
        );
      }}
    >
      <div>
        <h1 className="text-xl font-bold">
          {repairing ? `Reconnect ${agentName} to Matrix` : `Connect a Matrix account for ${agentName}`}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {repairing
            ? "Use the same bot account. Leave the fields blank to try the saved token again."
            : "The agent needs a Matrix account of its own. Paperclip connects out to your homeserver, so no public URL is needed."}
        </p>
      </div>

      <ol className="list-decimal space-y-3 pl-5 text-sm">
        <li>
          On your homeserver, create a new account for <strong>{agentName}</strong>.
        </li>
        <li>
          Get an access token by signing in as the bot from a terminal. Replace the username and password first.
          <div className="mt-2 flex items-start justify-between gap-3 rounded-lg border border-border p-3">
            <code className="min-w-0 break-all font-mono text-xs">{command}</code>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() =>
                void copyTextToClipboard(command).then(
                  () => setCopyStatus("copied"),
                  () => setCopyStatus("failed"),
                )
              }
            >
              <Copy className="size-4" />
              {copyStatus === "copied" ? "Copied" : "Copy command"}
            </Button>
          </div>
          {copyStatus === "failed" && (
            <p role="alert" className="mt-1 text-destructive">
              Couldn&apos;t copy the command. Select and copy it above.
            </p>
          )}
        </li>
        <li>
          Copy the <code className="font-mono">access_token</code> value from the reply. Don&apos;t use the token shown in
          Element: that session has its own encryption keys.
        </li>
      </ol>

      <div className="space-y-2">
        <label htmlFor="matrix-homeserver" className="text-sm font-medium">
          Homeserver address
        </label>
        <Input
          id="matrix-homeserver"
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? "Saved — leave blank to keep" : "https://matrix.example.com"}
          value={homeserver}
          aria-invalid={Boolean(homeserver.trim() && !address) || undefined}
          onChange={(event) => setHomeserver(event.target.value)}
        />
        {homeserver.trim() && !address && (
          <p role="alert" className="text-sm text-destructive">
            Enter the address of your homeserver, such as https://matrix.example.com.
          </p>
        )}
      </div>
      <div className="space-y-2">
        <label htmlFor="matrix-access-token" className="text-sm font-medium">
          Bot access token
        </label>
        <Input
          id="matrix-access-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? "Saved — leave blank to keep" : "syt_..."}
          value={accessToken}
          onChange={(event) => setAccessToken(event.target.value)}
        />
      </div>
      {askPassword && (
        <div className="space-y-2">
          <label htmlFor="matrix-password" className="text-sm font-medium">
            Bot password
          </label>
          <Input
            id="matrix-password"
            type="password"
            autoComplete="off"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <p className="text-sm text-muted-foreground">
            This account already has encryption set up. Paperclip uses the password once to replace the bot&apos;s encryption
            identity and never saves it. Other sessions signed in as the bot will need to be verified again.
          </p>
        </div>
      )}

      {connect.error && (
        <p role="alert" className="text-sm text-destructive">
          {sanitizedSetupErrorMessage(connect.error, connect.variables)}
        </p>
      )}

      <SetupWizardFooter disabled={connect.isPending} onSaveExit={onSaveExit}>
        <Button
          type="submit"
          disabled={
            connect.isPending || (entered ? !address || !accessToken.trim() || (askPassword && !password) : !saved)
          }
        >
          {connect.isPending && <Loader2 className="size-4 animate-spin" />}
          {keepConnection ? "Continue" : saved ? "Reconnect bot" : "Connect bot"}
        </Button>
      </SetupWizardFooter>
    </form>
  );
}
