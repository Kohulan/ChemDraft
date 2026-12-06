import { createEmptyDocument } from "@chemdraft/chem-core";
import { AssistantCapabilityPermissions, parsePluginManifest, type PluginSetupContext } from "@chemdraft/plugin-api";
import { describe, expect, it, vi } from "vitest";
import { PluginHost, type PluginSetupAppChooser, type RegisterPluginOptions } from "./index";

const id = "org.chemdraft.handoff.crystalBuilder";
const commandId = "plugin.testSetup.run";
const base = {
  id, name: "Setup Test", version: "1.0.0", apiVersion: "^0.1.31", setup: true, entry: "entry.js",
  contributes: { commands: [{ id: commandId, title: "Run" }] }
};
const official = { source: "catalog", repository: "jgassens/ChemDraft-CrystalBuilder-Plugin", checksumVerified: true } as const;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(finish => { resolve = finish; });
  return { resolve, promise };
}

describe("PluginHost setup", () => {
  it("shares the command storage while omitting the chooser and document capabilities without their grant", async () => {
    const chooser = vi.fn<PluginSetupAppChooser>();
    const manifest = parsePluginManifest({ ...base, permissions: ["native.execute", "plugin.storage", "document.read"] });
    const host = new PluginHost({ chooseSetupApp: chooser });
    const onSetup = vi.fn(async (context: PluginSetupContext) => {
      expect(Object.keys(context)).toEqual(["storage"]);
      await context.storage!.set("companion", 1);
    });
    const options: RegisterPluginOptions = {
      onSetup, commandHandlers: { [commandId]: ({ storage }) => storage!.get("companion") }
    };
    host.registerPlugin(manifest, options);
    await expect(host.runPluginSetup(manifest, options)).resolves.toBe("complete");
    await expect(host.invokeCommand(commandId)).resolves.toBe(1);
    expect(chooser).not.toHaveBeenCalled();
    await expect(host.runPluginSetup(manifest, options)).resolves.toBe("unchanged");
    expect(onSetup).toHaveBeenCalledTimes(1);
  });

  it("skips a declined picker automatically and preserves completion when a forced rerun is cancelled", async () => {
    const manifest = parsePluginManifest({ ...base, permissions: ["apps.handoff", "native.execute"] });
    const chooser = vi.fn<PluginSetupAppChooser>()
      .mockResolvedValueOnce({ status: "cancelled" })
      .mockResolvedValueOnce({ status: "chosen", app: { appId: "opaque", displayName: "App" } })
      .mockResolvedValueOnce({ status: "cancelled" });
    const host = new PluginHost({
      chooseSetupApp: chooser,
      appHandoffProvenance: { forRegistration: () => official, forCall: () => official }
    });
    const options: RegisterPluginOptions = { execution: "worker", onSetup: async ({ apps }) => {
      expect(Object.keys(apps!)).toEqual(["chooseApp"]);
      await apps!.chooseApp({ purpose: "Choose a companion app" });
    } };
    host.registerPlugin(manifest, options);
    await expect(host.runPluginSetup(manifest, options)).resolves.toBe("cancelled");
    expect(() => host.assertPluginToolReady(id)).toThrow(expect.objectContaining({
      code: "unavailable", message: expect.stringContaining("needs setup")
    }));
    await expect(host.runPluginSetup(manifest, options)).resolves.toBe("unchanged");
    await expect(host.runPluginSetup(manifest, options, { force: true })).resolves.toBe("complete");
    await expect(host.runPluginSetup(manifest, options, { force: true })).resolves.toBe("cancelled");
    await expect(host.runPluginSetup(manifest, options)).resolves.toBe("unchanged");
    expect(chooser).toHaveBeenCalledTimes(3);
  });

  it("records a completed hook even when closing the chooser rejects", async () => {
    const manifest = parsePluginManifest({ ...base, permissions: ["apps.handoff", "native.execute"] });
    const close = vi.fn().mockRejectedValue(new Error("Finish IPC rejected"));
    const host = new PluginHost({
      appHandoffProvenance: { forRegistration: () => official, forCall: () => official },
      openSetupAppChooser: async () => ({
        chooseApp: async () => ({ status: "chosen", app: { appId: "opaque", displayName: "App" } }),
        close
      })
    });
    const options: RegisterPluginOptions = { execution: "worker", onSetup: async ({ apps }) => {
      await apps!.chooseApp({ purpose: "Choose a companion app" });
    } };
    host.registerPlugin(manifest, options);
    await expect(host.runPluginSetup(manifest, options)).resolves.toBe("complete");
    await expect(host.runPluginSetup(manifest, options)).resolves.toBe("unchanged");
    expect(close).toHaveBeenCalledOnce();
  });

  it("times out the whole setup and can retry even if the chooser and its cleanup never answer", async () => {
    const manifest = parsePluginManifest({ ...base, permissions: ["apps.handoff", "native.execute"] });
    const choosing = deferred();
    const pending = deferred();
    const close = vi.fn(() => pending.promise);
    const host = new PluginHost({
      appHandoffProvenance: { forRegistration: () => official, forCall: () => official },
      openSetupAppChooser: async () => ({
        async chooseApp() { choosing.resolve(); await pending.promise; return { status: "cancelled" }; },
        close
      })
    });
    const options: RegisterPluginOptions = { execution: "worker", onSetup: async ({ apps }) => {
      await apps!.chooseApp({ purpose: "Choose a companion app" });
    } };
    host.registerPlugin(manifest, options);
    vi.useFakeTimers();
    try {
      const result = host.runPluginSetup(manifest, options);
      const timedOut = expect(result).rejects.toThrow("Plugin setup timed out. In Plugins, run setup again.");
      await choosing.promise;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await timedOut;
      expect(close).toHaveBeenCalledOnce();
      await expect(host.runPluginSetup(manifest, { ...options, onSetup: () => {} })).resolves.toBe("complete");
    } finally {
      pending.resolve();
      vi.useRealTimers();
    }
  });

  it.each(["returns", "aborts"] as const)("closes a pending native chooser when setup %s", async end => {
    const manifest = parsePluginManifest({ ...base, permissions: ["apps.handoff", "native.execute"] });
    const choosing = deferred();
    const reply = deferred();
    const canReturn = deferred();
    const closed = deferred();
    const close = vi.fn(async () => { closed.resolve(); });
    const host = new PluginHost({
      appHandoffProvenance: { forRegistration: () => official, forCall: () => official },
      openSetupAppChooser: async () => ({
        async chooseApp() {
          choosing.resolve();
          await reply.promise;
          return { status: "chosen", app: { appId: "opaque", displayName: "App" } };
        },
        close
      })
    });
    let lateChoice!: Promise<unknown>;
    const options: RegisterPluginOptions = { execution: "worker", onSetup: async ({ apps }) => {
      lateChoice = apps!.chooseApp({ purpose: "Choose a companion app" }).catch(error => error);
      await canReturn.promise;
    } };
    host.registerPlugin(manifest, options);
    const controller = new AbortController();
    const result = host.runPluginSetup(manifest, options, { signal: controller.signal });
    await choosing.promise;
    if (end === "aborts") {
      controller.abort();
      await closed.promise;
    }
    canReturn.resolve();
    await expect(result).resolves.toBe("cancelled");
    expect(close).toHaveBeenCalledOnce();
    reply.resolve();
    await expect(lateChoice).resolves.toMatchObject({ name: "AbortError" });
  });

  it("waits for commands and assistant handlers, including an aborted handler that is still unwinding", async () => {
    const manifest = parsePluginManifest({ ...base, permissions: [...AssistantCapabilityPermissions] });
    const host = new PluginHost();
    const command = deferred();
    const assistant = deferred();
    const entered = deferred();
    const setup = deferred();
    const onSetup = vi.fn(() => { entered.resolve(); return setup.promise; });
    const options: RegisterPluginOptions = {
      onSetup,
      commandHandlers: { [commandId]: () => command.promise },
      onAssistantToolCall: async () => { await assistant.promise; return { content: [] }; }
    };
    host.registerPlugin(manifest, options);
    await host.runPluginSetup(manifest, { onSetup: async () => {} });
    const running = host.invokeCommand(commandId);
    const abort = new AbortController();
    const tool = host.invokeAssistantTool(id, { sessionId: "session", name: "tool", input: {} }, abort.signal, []);
    abort.abort();
    host.forgetPluginSetup(id);
    await expect(host.runPluginSetup(manifest, options, { force: true })).rejects.toThrow("Finish using");
    const preparing = host.runPluginSetup(manifest, options);
    const duplicate = host.runPluginSetup(manifest, options);
    command.resolve();
    await running;
    expect(onSetup).not.toHaveBeenCalled();
    assistant.resolve();
    await tool;
    await entered.promise;
    await expect(host.invokeCommand(commandId)).rejects.toThrow("Wait for plugin setup");
    expect(onSetup).toHaveBeenCalledTimes(1);
    setup.resolve();
    await expect(Promise.all([preparing, duplicate])).resolves.toEqual(["complete", "complete"]);
  });

  it("rejects request-bound tools while setup waits for the command that opened the request", async () => {
    const manifest = parsePluginManifest({ ...base, permissions: ["document.read", "selection.read"] });
    const document = createEmptyDocument();
    const opened = deferred();
    const callTool = deferred();
    const handler = vi.fn();
    const host = new PluginHost({
      getActiveDocument: () => document, getActiveDocumentKey: () => "document",
      captureRequestDocument: () => ({ key: "document", read: () => document }),
      toolSessions: {
        open: async (binding, { requestId }) => {
          opened.resolve();
          await callTool.promise;
          await expect(binding.invoke({ name: "read", requestId, sessionId: "session", input: {} },
            new AbortController().signal, true, {})).resolves.toMatchObject({ ok: false, error: {
              code: "unavailable", message: "Setup Test is still being set up. Finish setup in Plugins and try again."
            } });
          return { sessionId: "session", tools: [] };
        },
        close: async () => {}
      }
    });
    const options: RegisterPluginOptions = { onSetup: vi.fn(), onToolCall: handler, commandHandlers: {
      [commandId]: async context => {
        const request = await context.requests!.begin({ label: "Read" });
        if (!request.ok) throw new Error(request.error.message);
        return context.toolSessions!.open({ requestId: request.value.requestId, definitions: [] });
      }
    } };
    host.registerPlugin(manifest, options);
    const command = host.invokeCommand(commandId);
    await opened.promise;
    const setup = host.runPluginSetup(manifest, options);
    expect(host.isPluginSetupRunning(id)).toBe(true);
    expect(options.onSetup).not.toHaveBeenCalled();
    callTool.resolve();
    await expect(command).resolves.toMatchObject({ ok: true });
    await expect(setup).resolves.toBe("complete");
    expect(handler).not.toHaveBeenCalled();
  });

  it("leaves picker timeouts to the native chooser and releases setup when it times out", async () => {
    vi.useFakeTimers();
    const manifest = parsePluginManifest({ ...base, permissions: ["apps.handoff", "native.execute"] });
    const timeout = deferred();
    const close = vi.fn(async () => {});
    const chooseApp = vi.fn(async () => {
      await timeout.promise;
      throw new Error("The app picker timed out.");
    });
    const host = new PluginHost({
      appHandoffProvenance: { forRegistration: () => official, forCall: () => official },
      openSetupAppChooser: async () => ({ chooseApp, close })
    });
    const options: RegisterPluginOptions = { execution: "worker", onSetup: async ({ apps }) => {
      await apps!.chooseApp({ purpose: "Choose a companion app" });
    } };
    host.registerPlugin(manifest, options);
    try {
      const timedOut = expect(host.runPluginSetup(manifest, options)).rejects.toThrow("The app picker timed out.");
      await vi.advanceTimersByTimeAsync(0);
      expect(chooseApp).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(240_000);
      expect(host.isPluginSetupRunning(id)).toBe(true);
      expect(close).not.toHaveBeenCalled();
      timeout.resolve();
      await timedOut;
      expect(close).toHaveBeenCalledOnce();
      expect(host.isPluginSetupRunning(id)).toBe(false);
      expect(() => host.assertPluginToolReady(id)).toThrow("needs setup");
      await expect(host.runPluginSetup(manifest, { onSetup: async () => {} }, { force: true })).resolves.toBe("complete");
    } finally { vi.useRealTimers(); }
  });
});
