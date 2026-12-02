import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  armAssistantToolHandoff, disarmAssistantRequestHandoffs, disarmAssistantToolHandoff, getAssistantToolHandoffInvocation
} from "./assistantInvocation";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const pluginId = "org.chemdraft.handoff.crystalBuilder";
const requestId = "request-one";
const invocationId = "invocation-one";
const input = { pluginId, requestId, invocationId };
const token = { pluginId, commandId: "assistant:invocation-one", nonce: "0123456789abcdef0123456789abcdef" };

describe("assistant handoff native relay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(async () => {
    await disarmAssistantToolHandoff(input);
    vi.useRealTimers();
  });

  it("resolves the native token only for the armed plugin and invocation", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(token);
    expect(getAssistantToolHandoffInvocation(input)).toBeUndefined();
    await armAssistantToolHandoff(input);
    expect(invoke).toHaveBeenCalledWith("app_handoff_assistant_invocation", { action: { phase: "arm", ...input } });
    expect(getAssistantToolHandoffInvocation(input)).toEqual(token);
    expect(getAssistantToolHandoffInvocation({ ...input, invocationId: "another" })).toBeUndefined();
    expect(getAssistantToolHandoffInvocation({ ...input, pluginId: "another" })).toBeUndefined();
    await disarmAssistantToolHandoff(input);
    expect(getAssistantToolHandoffInvocation(input)).toBeUndefined();
    expect(invoke).toHaveBeenLastCalledWith("app_handoff_assistant_invocation", {
      action: { phase: "disarm", invocation: token }
    });
  });

  it("disarms a native token if its request ends while arming is pending", async () => {
    let finishNativeArm!: (value: typeof token) => void;
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => { finishNativeArm = resolve; }));
    const armed = armAssistantToolHandoff(input);
    const refused = expect(armed).rejects.toThrow("ended");
    const ended = disarmAssistantRequestHandoffs(requestId);
    finishNativeArm(token);
    await ended;
    await refused;
    expect(invoke).toHaveBeenCalledWith("app_handoff_assistant_invocation", { action: { phase: "endRequest", requestId } });
    expect(invoke).toHaveBeenCalledWith("app_handoff_assistant_invocation", { action: { phase: "disarm", invocation: token } });
    expect(getAssistantToolHandoffInvocation(input)).toBeUndefined();
  });

  it("expires its relay lookup in ten minutes", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(token);
    await armAssistantToolHandoff(input);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(getAssistantToolHandoffInvocation(input)).toBeUndefined();
  });
});
