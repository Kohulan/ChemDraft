import {
  PluginAppHandoffPermissions, PluginAppHandoffSchemas,
  type PluginAppsAPI, type PluginManifest, type PluginSetupContext, type PluginStorage, type PluginWorkerRegistration
} from "@chemdraft/plugin-api";

export interface PluginSetupStore {
  has(id: string, version: string): boolean;
  complete(id: string, version: string, signal: AbortSignal, storage?: PluginStorage): void | Promise<void>;
  reset(id: string, version: string): void;
  forget(id: string): void;
}

export type PluginSetupResult = "complete" | "cancelled" | "unchanged" | "unsupported";
export type PluginSetupAppChooser = (
  plugin: Pick<PluginManifest, "id" | "version">,
  request: Parameters<PluginAppsAPI["chooseApp"]>[0],
  signal: AbortSignal
) => Promise<unknown>;

function memoryStore(): PluginSetupStore {
  const versions = new Map<string, Set<string>>();
  return {
    has: (id, version) => versions.get(id)?.has(version) ?? false,
    complete(id, version) {
      const completed = versions.get(id) ?? new Set<string>();
      completed.add(version);
      versions.set(id, completed);
    },
    reset: (id, version) => { versions.get(id)?.delete(version); },
    forget: id => { versions.delete(id); }
  };
}

/** Keeps the setup invocation exclusive even while a plugin command is still starting or unwinding. */
export class PluginSetupLifecycle {
  private readonly running = new Map<string, {
    stop: AbortController;
    signal: AbortSignal;
    active: boolean;
    result: Promise<PluginSetupResult>;
  }>();
  private readonly uses = new Map<string, Set<Promise<void>>>();

  constructor(private readonly store = memoryStore()) {}

  beginUse(id: string): () => void {
    if (this.running.get(id)?.active) throw new Error("Wait for plugin setup to finish before using this plugin.");
    const inUse = this.uses.get(id) ?? new Set();
    this.uses.set(id, inUse);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    inUse.add(pending);
    return () => {
      inUse.delete(pending);
      if (inUse.size === 0) this.uses.delete(id);
      finish();
    };
  }

  cancel(id: string): void {
    this.running.get(id)?.stop.abort();
  }

  forget(id: string): void {
    this.store.forget(id);
  }

  async run(
    manifest: PluginManifest,
    hook: NonNullable<PluginWorkerRegistration["onSetup"]>,
    getStorage: () => PluginStorage,
    chooseApp: PluginSetupAppChooser,
    { force = false, signal }: { force?: boolean; signal?: AbortSignal } = {}
  ): Promise<PluginSetupResult> {
    const { id, version, permissions } = manifest;
    const previous = this.running.get(id);
    if (previous) {
      if (!previous.signal.aborted) return previous.result;
      await previous.result.catch(() => {});
      return this.run(manifest, hook, getStorage, chooseApp, { force, signal });
    }
    if (signal?.aborted) return "cancelled";
    if (!force && this.store.has(id, version)) return "unchanged";
    if (force && this.uses.has(id)) throw new Error("Finish using this plugin before running setup.");

    const stop = new AbortController();
    const lifetime = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
    const result = Promise.resolve().then(async (): Promise<PluginSetupResult> => {
      for (let inUse = this.uses.get(id); inUse && !lifetime.aborted; inUse = this.uses.get(id)) {
        await Promise.all(inUse);
      }
      if (lifetime.aborted) return "cancelled";
      invocation.active = true;
      if (force) this.store.reset(id, version);

      let active = true;
      let cancelled = false;
      let choosing = false;
      const pending = new Set<Promise<unknown>>();
      const use = <T>(action: () => Promise<T>): Promise<T> => {
        if (!active || lifetime.aborted) return Promise.reject(new Error("Plugin setup has ended."));
        const call = Promise.resolve().then(() => {
          lifetime.throwIfAborted();
          return action();
        });
        pending.add(call);
        const remove = () => { pending.delete(call); };
        void call.then(remove, remove);
        return call;
      };
      const context: PluginSetupContext = {};
      const storage = permissions.includes("plugin.storage") ? getStorage() : undefined;
      if (storage) {
        context.storage = {
          get: key => use(() => storage.get(key)),
          set: (key, value) => use(() => storage.set(key, value)),
          delete: key => use(() => storage.delete(key)),
          listKeys: () => use(() => storage.listKeys())
        };
      }
      if (PluginAppHandoffPermissions.every(permission => permissions.includes(permission))) {
        context.apps = { chooseApp: request => use(async () => {
          if (cancelled) return { status: "cancelled" };
          if (choosing) throw new Error("Plugin setup already has an open app chooser.");
          const parsed = PluginAppHandoffSchemas.chooseApp.request.safeParse(request);
          if (!parsed.success) throw new Error("Invalid apps.chooseApp request.");
          choosing = true;
          try {
            const reply = await chooseApp({ id, version }, parsed.data, lifetime);
            const result = PluginAppHandoffSchemas.chooseApp.result.safeParse(reply);
            if (!result.success) throw new Error("The desktop returned an invalid apps.chooseApp result.");
            cancelled = result.data.status === "cancelled";
            return result.data;
          } finally {
            choosing = false;
          }
        }) };
      }
      try {
        await hook(context);
      } finally {
        active = false;
        await Promise.allSettled(pending);
      }
      if (cancelled || lifetime.aborted) return "cancelled";
      await this.store.complete(id, version, lifetime, storage);
      return "complete";
    });
    const invocation = { stop, signal: lifetime, active: false, result };
    this.running.set(id, invocation);
    try {
      return await result;
    } finally {
      if (this.running.get(id) === invocation) this.running.delete(id);
    }
  }
}
