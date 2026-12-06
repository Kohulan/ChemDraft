// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginCommandContext } from "@chemdraft/plugin-api";
import { MainWindow } from "./MainWindow";
import { createPhase4Document } from "./documentWorkflow";
import { deferred } from "./testSupport/deferred";
import { MemoryStorage } from "./testSupport/memoryStorage";

const native = vi.hoisted(() => ({
  listeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
  invoke: vi.fn(),
  runtime: undefined as import("./plugins/createPluginRuntime").DesktopPluginRuntime | undefined
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke, isTauri: () => false }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    const listeners = native.listeners.get(name) ?? new Set();
    listeners.add(handler);
    native.listeners.set(name, listeners);
    return () => listeners.delete(handler);
  },
  emit: async () => undefined
}));
vi.mock("./window-manager", async importOriginal => ({
  ...await importOriginal<typeof import("./window-manager")>(),
  isDesktopRuntime: () => true
}));
vi.mock("./plugins/pluginStagingFs", async importOriginal => ({
  ...await importOriginal<typeof import("./plugins/pluginStagingFs")>(),
  isTauriHost: () => false
}));
vi.mock("./plugins/createPluginRuntime", async importOriginal => {
  const actual = await importOriginal<typeof import("./plugins/createPluginRuntime")>();
  return {
    ...actual,
    createPluginRuntime: (options: import("./plugins/createPluginRuntime").DesktopPluginRuntimeOptions) => {
      native.runtime = actual.createPluginRuntime({ ...options, defaultPanelSurface: "window" });
      return native.runtime;
    }
  };
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement;

beforeEach(() => {
  native.runtime = undefined;
  vi.stubGlobal("localStorage", new MemoryStorage());
  window.localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  native.invoke.mockImplementation(async () => undefined);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  native.listeners.clear();
  native.invoke.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function overlay(): HTMLDivElement {
  const widget = container.querySelector<HTMLDivElement>(".plugin-canvas-overlay");
  expect(widget).not.toBeNull();
  return widget!;
}

function button(label: string): HTMLButtonElement {
  const matches = [...overlay().querySelectorAll<HTMLButtonElement>("button")].filter(item => item.textContent === label);
  expect(matches, `Expected one ${label} button`).toHaveLength(1);
  return matches[0]!;
}

describe("overlay Stop is bound to the request it stops", () => {
  it("expires a stalled Stop for request A on fallback, so it neither updates request B's overlay nor blocks B's Stop", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<MainWindow initialDocument={createPhase4Document("Overlay Stop")}
      initialPaletteMode="hidden" initialRulersVisible={false} nativePalette={false} />));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pluginId = "org.chemdraft.assistant";
    const commandId = "plugin.assistant.send";
    const stopId = "plugin.assistant.stop";
    const overlayId = "overlay.assistant.chat";
    const runs = [deferred<void>(), deferred<void>()];
    const lateStopA = deferred<void>();
    const lateStopAUpdate = vi.fn();
    let sends = 0, stops = 0;
    const text = (body: string) => ({ overlayId, sections: [{ kind: "text" as const, body }] });
    const send = vi.fn(async ({ overlays }: PluginCommandContext) => {
      const run = sends++;
      await overlays!.setContent(text(`Request ${run === 0 ? "A" : "B"} running`));
      await runs[run]!.promise;
    });
    const stop = vi.fn(async ({ overlays }: PluginCommandContext) => {
      if (stops++ === 0) {
        // Stop for A stalls past the fallback, then tries to report.
        await lateStopA.promise;
        try { await overlays!.setContent(text("Stop A late update")); lateStopAUpdate("applied"); }
        catch { lateStopAUpdate("refused"); }
        return;
      }
      runs[1]!.resolve();
    });
    const invokeMenu = () => window.dispatchEvent(new CustomEvent("chemdraft:native-command", { detail: { commandId } }));
    try {
      await act(async () => {
        native.runtime!.registerPlugin({
          id: pluginId, name: "Assistant", version: "1", apiVersion: "^0.1.29", entry: "index.js", permissions: ["ui.canvas", "ui.menu"],
          contributes: {
            commands: [{ id: commandId, title: "Send" }, { id: stopId, title: "Stop" }],
            menus: [{ id: "menu.assistant.send", title: "Send", location: "plugins", commandId }],
            canvasOverlays: [{ id: overlayId, title: "Assistant", commandId, icon: "data:image/png;base64,YQ==",
              prompt: { kind: "prompt", id: "prompt", label: "Ask", commandId } }]
          }
        }, { commandHandlers: { [commandId]: send, [stopId]: stop } });
      });
      await act(async () => overlay().querySelector<HTMLButtonElement>(".plugin-canvas-overlay-icon")!.click());

      // Request A, then Stop A, whose plugin command stalls past the five-second fallback.
      await act(async () => invokeMenu());
      expect(send).toHaveBeenCalledOnce();
      await act(async () => button("Stop").click());
      expect(stop).toHaveBeenCalledOnce();
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      // The fallback ended request A: the host Stop is gone until the next request.
      expect([...overlay().querySelectorAll("button")].filter(item => item.textContent === "Stop")).toEqual([]);

      // Request B starts while Stop A is still pending.
      await act(async () => invokeMenu());
      expect(send).toHaveBeenCalledTimes(2);
      expect(overlay().textContent).toContain("Request B running");

      // B's Stop reaches the plugin even though Stop A never settled.
      await act(async () => button("Stop").click());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(stop).toHaveBeenCalledTimes(2);

      // Stop A finally reports: it may not touch B's overlay.
      await act(async () => { lateStopA.resolve(); await vi.advanceTimersByTimeAsync(0); });
      expect(lateStopAUpdate).toHaveBeenCalledWith("refused");
      expect(overlay().textContent).not.toContain("Stop A late update");
      expect(overlay().textContent).toContain("Request B running");
    } finally {
      await act(async () => {
        runs.forEach(run => run.resolve());
        lateStopA.resolve();
        if (native.runtime!.host.getPlugin(pluginId)) native.runtime!.unregisterPlugin(pluginId);
      });
    }
  });
});
