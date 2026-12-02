import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPatch, createEmptyDocument, toEngineDocument, type ChemDraftDocument } from "@chemdraft/chem-core";
import {
  AssistantCapabilityPermissions, isPluginPermission, parsePluginManifest, runPluginWorker,
  type PluginAssistantToolHandler, type PluginManifest, type PluginWorkerHandle
} from "@chemdraft/plugin-api";
import { PluginHost, type RegisterPluginOptions } from "@chemdraft/plugin-host";
import { SharedAssistantToolPermission, type SharedAssistantToolContribution } from "../../../../packages/plugin-api/src/sharedAssistantTools";
import { PluginWorkerBridge } from "../plugins/PluginWorkerBridge";
import { createWorkerRoutedOptions } from "../plugins/registerBundledPlugins";
import type { NativeToolCatalog } from "../plugins/toolSessions/transport";
import { AssistantToolsController, type HandoffArming } from "./AssistantToolsController";
import { AssistantTransactions } from "./assistantTransaction";
import type { McpBridgeRequest, McpBridgeResponse } from "./assistantMcpEngine";
import type { AssistantHistoryPort } from "./historyPort";
import { testContext } from "./tools/testContext";

const requester = { id: "org.test.requester", name: "Requester" };
const crystalBuilder = { id: "org.chemdraft.handoff.crystalBuilder", name: "Crystal Builder" };
const result = { content: [{ type: "text" as const, text: "Completed" }] };
const tool = (name: string, timeoutSeconds?: number): SharedAssistantToolContribution =>
  ({ name, description: `Run ${name}.`, inputSchema: { type: "object" }, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) });

function setup(handoffArming?: HandoffArming) {
  const fixture = testContext();
  const tabId = fixture.context.tabId;
  const backgroundTab = "other-tab";
  const originals = fixture.context.getDocument()!;
  const document = toEngineDocument({ ...originals, selection: { objectIds: [fixture.text.id], pageId: originals.pages[0]!.id } });
  const tabs = new Map([[tabId, document], [backgroundTab, createEmptyDocument()]]);
  let activeTab = tabId;
  const history: { tabId: string; label: string; after: ChemDraftDocument }[] = [];
  const port: AssistantHistoryPort = {
    read: id => tabs.get(id),
    push: (id, _before, after, label, guard) => { guard?.(after); history.push({ tabId: id, label, after }); tabs.set(id, after); },
    amend: (id, after, label, guard) => { guard?.(after); Object.assign(history.at(-1)!, { tabId: id, label, after }); tabs.set(id, after); },
    select: () => {}, onUserEdit: () => () => {}, undo: () => false
  };
  const transactions = new AssistantTransactions(port);
  const listeners = new Map<string, (message: McpBridgeRequest) => void>();
  const engine = {
    open: vi.fn(async (_plugin, listener: (message: McpBridgeRequest) => void, _catalog: NativeToolCatalog) => {
      const sessionId = `session-${listeners.size}`;
      listeners.set(sessionId, listener);
      return { sessionId, serverName: "chemdraft" as const };
    }),
    close: vi.fn(async (_id: string) => {}),
    respond: vi.fn(async (_session: string, _id: string, _response: McpBridgeResponse) => {}),
    status: async () => ({ listening: true, sessionCount: listeners.size })
  };
  const controller = new AssistantToolsController({
    host: (): PluginHost => host, engine, handoffArming, getActiveTabId: () => activeTab,
    getSelectionIds: () => tabs.get(activeTab)!.selection.objectIds,
    readDocument: port.read, runWrite: async apply => apply(),
    transactions: () => transactions, createContext: () => fixture.context
  });
  const provenance = { source: "catalog" as const, repository: "jgassens/ChemDraft-CrystalBuilder-Plugin", checksumVerified: true };
  const transport = vi.fn(async (..._args: unknown[]) => ({ status: "sent" }));
  const host = new PluginHost({
    assistant: controller, getActiveDocument: () => tabs.get(activeTab),
    appHandoffTransport: transport, appHandoffProvenance: { forRegistration: () => provenance, forCall: () => provenance }
  });
  host.registerPlugin({ ...requester, version: "1", apiVersion: "^0.1.29", entry: "worker.js",
    permissions: AssistantCapabilityPermissions }, { onAssistantToolCall: async () => result });
  let sequence = 0;
  function bridge(sessionId: string, method: string, params?: unknown) {
    const requestId = String(++sequence);
    listeners.get(sessionId)!({ sessionId, requestId, method, params });
    return { requestId, response: async () => {
      await vi.waitFor(() => expect(engine.respond).toHaveBeenCalledWith(sessionId, requestId, expect.anything()));
      return engine.respond.mock.calls.find(call => call[0] === sessionId && call[1] === requestId)![2];
    } };
  }
  const open = async (extraTools?: SharedAssistantToolContribution[]) => {
    const { requestId } = await controller.beginRequest(requester, { prompt: "Build", label: "Shared operation" });
    return { requestId, ...await controller.createToolSession(requester, { requestId, extraTools }) };
  };
  const call = (sessionId: string, name: string, input = {}) => bridge(sessionId, "tools/call", { name, arguments: input });
  return { ...fixture, host, controller, engine, tabs, tabId, backgroundTab, history, bridge, open, call, transport,
    cancel: (sessionId: string, requestId: string) => listeners.get(sessionId)!({ sessionId, requestId, method: "cancel", params: null }),
    activate: (id: string) => { activeTab = id; },
    finish: () => { controller.closeAllForPlugin(requester.id); transactions.dispose(); } };
}

function register(
  host: PluginHost, plugin: { id: string; name: string }, assistantTools: SharedAssistantToolContribution[],
  makeOptions: (manifest: PluginManifest) => RegisterPluginOptions,
  permissions: string[] = [], share = true
) {
  const base = { ...plugin, version: "1", apiVersion: "^0.1.29", entry: "worker.js", permissions };
  const shared = { ...base, permissions: [...permissions, SharedAssistantToolPermission], contributes: { assistantTools } };
  if (share && isPluginPermission(SharedAssistantToolPermission)) {
    return host.registerPlugin(shared, makeOptions(parsePluginManifest(shared)));
  }
  // Supply the raw contribution through the accessor while this isolated slice awaits the SDK manifest change.
  const raw = share ? shared : { ...shared, permissions };
  const attach = (manifest: PluginManifest) => Object.assign(manifest, { permissions: raw.permissions,
    contributes: { ...manifest.contributes, ...raw.contributes } });
  const registered = host.registerPlugin(base, makeOptions(attach(parsePluginManifest(base))));
  attach(registered.manifest);
  return registered;
}

function worker(manifest: PluginManifest, handler: PluginAssistantToolHandler) {
  return new PluginWorkerBridge({ pluginId: manifest.id, createWorker: () => {
    let mainListener: (event: { data: unknown }) => void;
    let workerListener: (event: { data: unknown }) => void;
    function deliver(listener: () => (event: { data: unknown }) => void, message: unknown) {
      const data = structuredClone(message);
      queueMicrotask(() => listener()({ data }));
    }
    runPluginWorker({ manifest, commandHandlers: {}, onAssistantToolCall: handler }, {
      postMessage: message => deliver(() => mainListener, message),
      addEventListener: (_type, listener) => { workerListener = listener; }
    });
    return { postMessage: message => deliver(() => workerListener, message), terminate: () => {},
      addEventListener: (type, listener) => { if (type === "message") mainListener = listener; } } as PluginWorkerHandle;
  } });
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("shared assistant tools", () => {
  it("lists eligible owners in the session and MCP catalog and refuses every colliding shared name", async () => {
    const s = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const opts = (): RegisterPluginOptions => ({ execution: "worker", onAssistantToolCall: async () => result });
    try {
      register(s.host, { id: "org.test.first", name: "First" }, ["build_framework", "duplicate", "get_document", "local"].map(name => tool(name)), opts);
      register(s.host, { id: "org.test.second", name: "Second" }, [tool("duplicate")], opts);
      register(s.host, { id: "org.test.ungranted", name: "Ungranted" }, [tool("ungranted")], opts, [], false);
      const disabled = register(s.host, { id: "org.test.disabled", name: "Disabled" }, [tool("disabled")], opts);
      s.host.unregisterPlugin(disabled.manifest.id);
      const { sessionId, tools } = await s.open([tool("local")]);
      const catalog = s.engine.open.mock.calls[0]![2].tools;
      expect(tools).toEqual(catalog.map(({ name }) => name));
      expect(tools).toContain("build_framework");
      expect(tools).not.toContain("duplicate");
      expect(tools).not.toContain("ungranted");
      expect(tools).not.toContain("disabled");
      expect(warn.mock.calls.map(([message]) => message)).toEqual([
        expect.stringContaining("get_document"), expect.stringContaining("local"), expect.stringContaining("duplicate")
      ]);
      const reply = await s.bridge(sessionId, "tools/list").response();
      expect(reply).toMatchObject({ result: { tools: expect.arrayContaining([
        { name: "build_framework", description: "[First] Run build_framework.", inputSchema: { type: "object" } },
        { name: "local", description: "Run local.", inputSchema: { type: "object" } }
      ]) } });
    } finally { s.finish(); }
  });

  it("starts the owning worker on demand and applies only the owner's permissions", async () => {
    const s = setup();
    const owner = { id: "org.test.owner", name: "Owner" };
    let bridge: PluginWorkerBridge | undefined;
    const handler = vi.fn<PluginAssistantToolHandler>(async (context, call) => {
      expect(context.plugin.id).toBe(owner.id);
      expect(context.selection).toBeUndefined();
      expect(context.documents.applyPatch).toBeUndefined();
      expect(context.assistant).toBeUndefined();
      await expect(context.documents.getActiveDocument()).rejects.toThrow("document.read");
      expect(call).toMatchObject({ name: "build_framework", input: { topology: "pcu" } });
      return result;
    });
    try {
      register(s.host, owner, [tool("build_framework")], manifest => {
        bridge = worker(manifest, handler);
        return createWorkerRoutedOptions(manifest, bridge);
      });
      const { sessionId } = await s.open();
      expect(bridge!.hasAssistantToolHandler()).toBe(false);
      expect(await s.call(sessionId, "build_framework", { topology: "pcu" }).response()).toEqual({ result });
      expect(handler).toHaveBeenCalledOnce();
      s.host.unregisterPlugin(owner.id);
      expect(await s.call(sessionId, "build_framework").response()).toMatchObject({ result: { isError: true } });
      expect(handler).toHaveBeenCalledOnce();
    } finally { bridge?.terminate(); s.finish(); }
  });

  it("reads the Send selection and groups scoped writes into the requesting tab's undo entry", async () => {
    const s = setup();
    const pageId = s.tabs.get(s.tabId)!.pages[0]!.id;
    const patch = (objectId: string) => ({ patch: { op: "removeObject" as const, objectId }, reason: "Remove" });
    try {
      register(s.host, { id: "org.test.writer", name: "Writer" }, [tool("write_shared")], () => ({
        execution: "worker",
        onAssistantToolCall: async context => {
          expect((await context.documents.getActiveDocument())!.selection.objectIds).toEqual([s.text.id]);
          expect((await context.selection!.getSelection()).objectIds).toEqual([s.text.id]);
          const write = context.documents.applyPatch!;
          await expect(write(patch(s.molecule.id))).rejects.toThrow(/scope|selected/i);
          const object = { ...s.text, id: "shared_caption" };
          const inserted = await write({ patch: { op: "addObject", pageId, object }, reason: "Caption" });
          expect(inserted.objectIds).toContain(object.id);
          await write(patch(object.id));
          await write(patch(s.text.id));
          return result;
        }
      }), ["document.read", "selection.read", "document.write", "chemistry.compute"]);
      const { sessionId } = await s.open();
      const selected = s.tabs.get(s.tabId)!;
      s.tabs.set(s.tabId, applyPatch(selected, { op: "setSelection", objectIds: [s.molecule.id], pageId }));
      const other = s.tabs.get(s.backgroundTab);
      s.activate(s.backgroundTab);
      expect(await s.call(sessionId, "write_shared").response()).toEqual({ result });
      expect(s.history).toEqual([{ tabId: s.tabId, label: "ChemDraft Assistant: Shared operation", after: s.tabs.get(s.tabId) }]);
      expect(s.tabs.get(s.tabId)!.pages[0]!.objects.map(object => object.id)).toEqual([s.molecule.id]);
      expect(s.tabs.get(s.backgroundTab)).toBe(other);
    } finally { s.finish(); }
  });

  it.each(["deadline", "request end", "MCP cancellation"] as const)("aborts the owner's handler on %s", async reason => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = setup();
    let signal: AbortSignal | undefined;
    const handler: PluginAssistantToolHandler = (_context, _call, stop) => {
      signal = stop;
      return new Promise((_, reject) => stop.addEventListener("abort", () => reject(stop.reason), { once: true }));
    };
    try {
      register(s.host, { id: "org.test.delayed", name: "Delayed" }, [tool("wait", 1)],
        () => ({ execution: "worker", onAssistantToolCall: handler }));
      const { requestId, sessionId } = await s.open();
      const pending = s.call(sessionId, "wait");
      expect(signal?.aborted).toBe(false);
      if (reason === "deadline") {
        await vi.advanceTimersByTimeAsync(999);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      } else if (reason === "request end") await s.controller.endRequest(requester, { requestId });
      else s.cancel(sessionId, pending.requestId);
      expect(signal?.aborted).toBe(true);
      const response = await pending.response();
      expect(response).toMatchObject({ result: { isError: true, content: [{ text: expect.stringMatching(
        reason === "deadline" ? /deadline exceeded \(1 s\)/ : /cancel|abort/i
      ) }] } });
    } finally { s.finish(); }
  });

  it.each([true, false])("arms before the callback and disarms after settlement (success %s)", async success => {
    const order: string[] = [];
    const arming = {
      armAssistantToolHandoff: vi.fn<HandoffArming["armAssistantToolHandoff"]>(async () => { order.push("arm"); }),
      disarmAssistantToolHandoff: vi.fn<HandoffArming["disarmAssistantToolHandoff"]>(async () => { order.push("disarm"); })
    };
    const s = setup(arming);
    try {
      register(s.host, crystalBuilder, [tool("build_framework")], () => ({
        execution: "worker", onAssistantToolCall: async context => {
          order.push("handler");
          if (!success) throw new Error("Build failed");
          expect(await context.apps!.sendFile({ appId: "app", fileName: "notes", extension: "txt", text: "Hello" })).toEqual({ status: "sent" });
          return result;
        }
      }), ["apps.handoff", "native.execute"]);
      const { sessionId, requestId } = await s.open();
      const response = await s.call(sessionId, "build_framework", { invocationId: "untrusted" }).response();
      expect(response).toMatchObject({ result: success ? result : { isError: true, content: [{ text: "Build failed" }] } });
      expect(order).toEqual(["arm", "handler", "disarm"]);
      const { invocationId } = arming.armAssistantToolHandoff.mock.calls[0]![0];
      expect(arming.armAssistantToolHandoff).toHaveBeenCalledWith({ pluginId: crystalBuilder.id, requestId, invocationId });
      expect(arming.disarmAssistantToolHandoff).toHaveBeenCalledExactlyOnceWith({ pluginId: crystalBuilder.id, invocationId });
      if (success) expect(s.transport).toHaveBeenCalledWith({ pluginId: crystalBuilder.id, commandId: "build_framework", nonce: invocationId },
        "sendFile", expect.anything());
    } finally { s.finish(); }
  });

  it("refuses handoff-capable tools when the native armer is unavailable", async () => {
    const s = setup();
    const handler = vi.fn(async () => result);
    try {
      register(s.host, crystalBuilder, [tool("build_framework")], () => ({
        execution: "worker", onAssistantToolCall: handler
      }), ["apps.handoff", "native.execute"]);
      const { sessionId } = await s.open();
      expect(await s.call(sessionId, "build_framework").response()).toMatchObject({
        result: { isError: true, content: [{ text: expect.stringContaining("App handoff is unavailable") }] }
      });
      expect(handler).not.toHaveBeenCalled();
      expect(s.transport).not.toHaveBeenCalled();
    } finally { s.finish(); }
  });

  it("disarms when the request ends even while the worker callback remains pending", async () => {
    const arming = { armAssistantToolHandoff: vi.fn(async () => {}), disarmAssistantToolHandoff: vi.fn(async () => {}) };
    const s = setup(arming);
    let finish!: () => void;
    const handler = vi.fn(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return result;
    });
    try {
      register(s.host, crystalBuilder, [tool("build_framework")], () => ({
        execution: "worker", onAssistantToolCall: handler
      }), ["apps.handoff", "native.execute"]);
      const { sessionId, requestId } = await s.open();
      const pending = s.call(sessionId, "build_framework");
      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
      await s.controller.endRequest(requester, { requestId });
      expect(await pending.response()).toMatchObject({ result: { isError: true } });
      expect(arming.disarmAssistantToolHandoff).toHaveBeenCalledOnce();
    } finally { finish?.(); s.finish(); }
  });
});
