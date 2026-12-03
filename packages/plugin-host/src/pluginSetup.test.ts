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
    const running = host.invokeCommand(commandId);
    const abort = new AbortController();
    const tool = host.invokeAssistantTool(id, { sessionId: "session", name: "tool", input: {} }, abort.signal, []);
    abort.abort();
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
});
