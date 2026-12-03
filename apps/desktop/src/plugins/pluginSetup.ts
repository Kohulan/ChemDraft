import type { PluginSetupStore } from "@chemdraft/plugin-host";
import { safeLocalStorage } from "../appUpdates";
import { flushPersistentPluginStorage } from "./pluginStorage";
import type { DesktopPluginRuntime } from "./createPluginRuntime";
import type { BundledPluginDescriptor } from "./registerBundledPlugins";

const setupKey = (id: string) => `chemdraft.plugins.setup.${id}`;

export const pluginSetupCommandId = (id: string): string => `plugins.setup.${id}`;

export function createPluginSetupStore(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined = safeLocalStorage()
): PluginSetupStore {
  const session = new Map<string, string[]>();
  const read = (id: string): string[] => {
    if (!storage) return session.get(id) ?? [];
    const raw = storage.getItem(setupKey(id));
    if (raw === null) return [];
    try {
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
    } catch {
      return [];
    }
  };
  const write = (id: string, versions: string[]) => {
    if (storage) storage.setItem(setupKey(id), JSON.stringify(versions));
    else session.set(id, versions);
  };
  return {
    has: (id, version) => read(id).includes(version),
    async complete(id, version, signal, settings) {
      await flushPersistentPluginStorage(settings);
      signal.throwIfAborted();
      write(id, [...new Set([...read(id), version])]);
    },
    reset: (id, version) => write(id, read(id).filter(value => value !== version)),
    forget(id) {
      if (storage) storage.removeItem(setupKey(id));
      else session.delete(id);
    }
  };
}

export async function runInstalledPluginSetup(
  runtime: DesktopPluginRuntime, descriptor: BundledPluginDescriptor, signal?: AbortSignal
): Promise<void> {
  if (!descriptor.installedRecord || !descriptor.manifest.setup) return;
  try {
    await runtime.host.runPluginSetup(descriptor.manifest, descriptor.options, { signal });
  } catch (error) {
    if (signal?.aborted) return;
    const message = `Setup for "${descriptor.manifest.name}" did not complete: ${error instanceof Error ? error.message : String(error)}`;
    try {
      runtime.panels.reportDiagnostic("installed-plugin-setup-failed", message);
    } catch {
      console.error(message);
    }
  }
}
