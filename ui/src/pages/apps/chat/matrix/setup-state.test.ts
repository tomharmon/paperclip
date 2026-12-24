import { describe, expect, it } from "vitest";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { homeserverAddress, matrixLoginCommand, matrixSetupState } from "./setup-state";

const endpoint = (step: string, providerAccountId: string | null = "@ada:example.com") =>
  ({ id: "ep-1", provider: "matrix", providerAccountId, setup: { step } }) as unknown as ChatEndpoint;

describe("Matrix setup state", () => {
  it("opens each step only when the one before it is done", () => {
    const step = (value: ChatEndpoint | null, extra = {}) =>
      matrixSetupState({ endpoint: value, repairing: false, identityReady: false, ...extra }).availableStep;
    expect(step(null)).toBe(0);
    expect(step(endpoint("provider_setup", null))).toBe(1);
    expect(step(endpoint("test"))).toBe(2);
    expect(step(endpoint("test"), { identityReady: true })).toBe(3);
    expect(step(endpoint("complete"))).toBe(3);
    expect(step(endpoint("complete"), { repairing: true })).toBe(1);
  });

  it("accepts a bare server name and keeps only the origin", () => {
    expect(homeserverAddress(" matrix.example.com ")).toBe("https://matrix.example.com");
    expect(homeserverAddress("http://localhost:8008/_matrix/")).toBe("http://localhost:8008");
    expect(homeserverAddress("")).toBeNull();
    expect(homeserverAddress("https://")).toBeNull();
  });

  it("quotes the homeserver address in the login command", () => {
    expect(matrixLoginCommand("https://matrix.example.com")).toContain("'https://matrix.example.com/_matrix/client/v3/login'");
    expect(matrixLoginCommand("https://a'b")).toContain("'https://a'\\''b/");
  });
});
