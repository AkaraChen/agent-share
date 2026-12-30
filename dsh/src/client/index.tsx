import { installNativePermission, type PermissionEntry } from "./native-permission.tsx";
import * as React from "react";
import {
  ACP_ADAPTER_PACKAGE,
  PLUGIN_ID,
  TYPERT_NAMESPACE,
  type AgentRemoteRpcApi,
  type CreateSharedMemberInput,
  type DshRemoteDeviceInfo,
  type LocalServerConfig,
  type PluginStateSnapshot,
  type RemoteServerInput,
  type SuggestLocalPortsInput,
  type SuggestedLocalPorts,
  type UpdateSharedMemberInput,
} from "../shared/types.ts";
import {
  TYPERT_REMOTE,
  unwrapRemoteResult,
  type RemoteResult,
} from "../typert/contract.ts";
import {
  FLAT_LOCALE_BUNDLES,
  LOCALE_BUNDLES,
  getLocaleBundle,
} from "./i18n.ts";
import {
  AgentRemoteSettingsPage,
  type AgentRemoteSettingsPageProps,
} from "./settings-page.tsx";

export interface DshLocaleSnapshot {
  active: string;
  locales?: string[];
  revision?: number;
}

export interface DshClientLocaleService {
  register?(
    ns: string,
    locale: string,
    dict: Record<string, string>,
  ): (() => void) | void;
  getLocale?(): DshLocaleSnapshot | string;
  subscribe?(listener: () => void): (() => void) | void;
}

export type RawRemoteNamespace = {
  [K in keyof AgentRemoteRpcApi]: (
    ...args: Parameters<NonNullable<AgentRemoteRpcApi[K]>>
  ) => Promise<
    | Awaited<ReturnType<NonNullable<AgentRemoteRpcApi[K]>>>
    | RemoteResult<Awaited<ReturnType<NonNullable<AgentRemoteRpcApi[K]>>>>
  >;
};

export interface DshModelDirectorySnapshot {
  current?: { provider?: string; model?: string } | null;
  pending?: { provider?: string; model?: string } | null;
  status?: "idle" | "loading" | "selecting" | "ready" | "error";
}

export interface DshModelDirectoryLike {
  store: {
    getSnapshot(): DshModelDirectorySnapshot;
    subscribe(listener: () => void): () => void;
  };
  load?(): Promise<unknown> | void;
}

export interface DshModelCatalogStateLike {
  subscribe?(listener: () => void): () => void;
  getSnapshot?(): {
    status?: string;
    error?: unknown;
    groups?: readonly { provider?: string; error?: unknown }[];
  } | undefined;
}

export interface DshModelCatalogDirectoryLike {
  refresh?(): void;
  load?(): Promise<unknown>;
  store?: {
    subscribe?(listener: () => void): () => void;
    getSnapshot?(): {
      status?: string;
      error?: unknown;
      value?: {
        failures?: readonly { provider?: string; error?: unknown }[];
      } | null;
    } | undefined;
  };
}

export interface DshModelDirectoriesServiceLike {
  directoryFor?(sessionId: string): DshModelDirectoryLike;
  pickerGroups?(groups: readonly unknown[]): readonly unknown[];
  refreshCatalog?(): Promise<void>;
  catalogState?: DshModelCatalogStateLike;
  /** DSH 0.3.x internal shared ModelCatalogDirectory. */
  catalog?: DshModelCatalogDirectoryLike;
}

export interface DshClientRemoteService {
  $mount?(
    descriptor: typeof TYPERT_REMOTE,
  ): Promise<(() => void | Promise<void>) | void> | (() => void | Promise<void>) | void;
  agentRemote?: RawRemoteNamespace;
  [key: string]: unknown;
}

export interface DshClientSlotsService {
  entries?(name: string): readonly PermissionEntry[];
  entriesOfSlot?(name: string): readonly PermissionEntry[];
  subscribe?(name: string, listener: () => void): () => void;
  inject(
    slotName: string,
    factory: () => (() => void) | void,
  ): (() => void) | void;
  register(
    options: Record<string, unknown>,
    component: React.ComponentType<any>,
  ): (() => void) | void;
}

export interface DshClientContext {
  locale?: DshClientLocaleService;
  remote?: DshClientRemoteService;
  slots?: DshClientSlotsService;
  modelDirectories?: DshModelDirectoriesServiceLike;
  get?(name: string): unknown;
  inject?(
    deps: readonly string[],
    callback: (subCtx: DshClientContext) => (() => void) | void,
  ): (() => void) | void;
  /** Real Cordis `ctx.effect(setup)`: runs `setup()` immediately and invokes returned disposer on unload. */
  effect?(setup: () => (() => void | Promise<void>) | void): void;
}

export const ACP_TRIGGER_BUSY_STYLE_ID = `${PLUGIN_ID}-acp-busy-style`;
export const ACP_TRIGGER_BUSY_CSS = `
button:is([data-acp-agent-menu-trigger], [data-acp-expanded-setting]):is(:disabled, [aria-disabled="true"], [aria-busy="true"]),
button:is([data-acp-agent-menu-trigger], [data-acp-expanded-setting]):is(:disabled, [aria-disabled="true"], [aria-busy="true"]) * {
  color: var(--dsw-alias-label-dimmed) !important;
}
[data-agent-share-command-hint] {
  display: none !important;
}
`.trim();

const commandHints = new Set([
  "Agent 连接并公布命令后，可在这里查看。",
  "Commands appear here when the connected Agent advertises them.",
]);

// DSH portals menus directly into body. The adapter's commands-pending key
// isn't rendered, so match only its exact label in the workspace menu footer.
function watchWorkspaceMenu(doc: Document) {
  const Observer = doc.defaultView?.MutationObserver;
  if (!Observer || !doc.body) return;
  const marked = new Set<Element>();
  const reset = () => {
    observer.disconnect();
    for (const el of marked) el.removeAttribute("data-agent-share-command-hint");
    marked.clear();
  };
  const observer = new Observer(sync);
  function sync() {
    reset();
    observer.observe(doc.body, { childList: true });
    for (const menu of doc.body.children) {
      if (menu.getAttribute("role") !== "menu") continue;
      const settings = menu.querySelectorAll(`[data-plugin="${ACP_ADAPTER_PACKAGE}"]`);
      if (![...settings].some(row => row.firstElementChild?.textContent === "工作位置")) continue;
      observer.observe(menu, { childList: true, characterData: true, subtree: true });
      const footer = menu.querySelector(':scope > [role="presentation"] + [role="presentation"]');
      if (!footer) continue;
      for (const row of footer.children) {
        if (row.getAttribute("role") !== "presentation" || !commandHints.has(row.textContent ?? "")) continue;
        const target = footer.childElementCount === 1 ? footer : row;
        target.setAttribute("data-agent-share-command-hint", "");
        marked.add(target);
      }
    }
  }
  sync();
  return reset;
}

const styleMounts = new WeakMap<Document, { count: number; stop?: () => void }>();

export function mountAcpTriggerBusyStyle(
  doc: Document | null | undefined,
): (() => void) | undefined {
  if (!doc?.head || typeof doc.createElement !== "function") {
    return undefined;
  }
  const mount = styleMounts.get(doc) ?? { count: 0, stop: watchWorkspaceMenu(doc) };
  mount.count++;
  styleMounts.set(doc, mount);
  if (!doc.getElementById(ACP_TRIGGER_BUSY_STYLE_ID)) {
    const styleEl = doc.createElement("style");
    styleEl.id = ACP_TRIGGER_BUSY_STYLE_ID;
    styleEl.textContent = ACP_TRIGGER_BUSY_CSS;
    doc.head.appendChild(styleEl);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--mount.count === 0) {
      mount.stop?.();
      styleMounts.delete(doc);
      doc.getElementById(ACP_TRIGGER_BUSY_STYLE_ID)?.remove();
    }
  };
}

export interface SlotViewProps extends Partial<AgentRemoteSettingsPageProps> {
  view?: "summary" | "page";
  sessionId?: string;
  useProjection?: <T = unknown>(name: string) => T;
}

export const name = PLUGIN_ID;
export const inject = ["remote", "slots", "locale"];

function readActiveLocale(ctx: DshClientContext): string {
  const raw = ctx.locale?.getLocale?.();
  if (typeof raw === "string") {
    return raw;
  }
  if (raw && typeof raw === "object" && typeof raw.active === "string") {
    return raw.active;
  }
  return typeof navigator !== "undefined" ? navigator.language : "en";
}

function wrapRemoteNamespace(raw: RawRemoteNamespace): AgentRemoteRpcApi {
  return {
    async getState(): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.getState());
    },
    async setBinaryPath(binaryPath: string): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.setBinaryPath(binaryPath));
    },
    async ensureBinary(): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.ensureBinary());
    },
    async updateLocalServer(
      patch: Partial<LocalServerConfig>,
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.updateLocalServer(patch));
    },
    async suggestLocalPorts(
      input: SuggestLocalPortsInput,
    ): Promise<SuggestedLocalPorts> {
      return unwrapRemoteResult(await raw.suggestLocalPorts(input));
    },
    async probeLocalAgents(): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.probeLocalAgents());
    },
    async saveRemoteServer(input: RemoteServerInput): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.saveRemoteServer(input));
    },
    async deleteRemoteServer(id: string): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.deleteRemoteServer(id));
    },
    async toggleRemoteServer(
      id: string,
      enabled: boolean,
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.toggleRemoteServer(id, enabled));
    },
    async probeRemoteServer(
      id: string,
      options?: { trustNewFingerprint?: boolean },
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.probeRemoteServer(id, options));
    },
    async refreshRemoteServers(options?: {
      force?: boolean;
      minIntervalMs?: number;
    }): Promise<{ refreshed: boolean; changed: boolean }> {
      if (typeof raw.refreshRemoteServers !== "function") {
        return { refreshed: false, changed: false };
      }
      return unwrapRemoteResult(await raw.refreshRemoteServers(options));
    },
    async createAgentShareInvite() {
      return unwrapRemoteResult(await raw.createAgentShareInvite());
    },
    async acceptAgentShareInvite(code) {
      return unwrapRemoteResult(await raw.acceptAgentShareInvite(code));
    },
    async listDshRemoteDevices(): Promise<DshRemoteDeviceInfo[]> {
      return unwrapRemoteResult(await raw.listDshRemoteDevices());
    },
    async installAcpAdapter(): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.installAcpAdapter());
    },
    async listLocalAgentModels(agentId: string) {
      return unwrapRemoteResult(await raw.listLocalAgentModels(agentId));
    },
    async createSharedMember(
      input: CreateSharedMemberInput,
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.createSharedMember(input));
    },
    async updateSharedMember(
      input: UpdateSharedMemberInput,
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.updateSharedMember(input));
    },
    async deleteSharedMember(userId: string): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.deleteSharedMember(userId));
    },
  };
}

function readRemoteNamespace<T>(ctx: DshClientContext, name: string): T | undefined {
  // DSH 0.4 uses flat Cordis keys. Older gateways publish dotted keys.
  const service = ctx.get?.(`remote:${name}`) ?? ctx.get?.(`remote.${name}`);
  if (service != null) return service as T;
  // Accessing an uninjected namespace through the Cordis proxy can throw.
  if (ctx.remote && Object.prototype.hasOwnProperty.call(ctx.remote, name)) {
    return ctx.remote[name] as T | undefined;
  }
  return undefined;
}

function resolveRemoteApi(ctx: DshClientContext): AgentRemoteRpcApi | null {
  const raw = readRemoteNamespace<RawRemoteNamespace>(ctx, TYPERT_NAMESPACE);
  if (!raw) return null;
  return wrapRemoteNamespace(raw);
}

function readOptionalClientService<T>(
  ctx: DshClientContext,
  key: string,
): T | undefined {
  if (typeof ctx.get === "function") {
    const val = ctx.get(key) as T | undefined;
    if (val !== undefined) return val;
  }
  if (Object.prototype.hasOwnProperty.call(ctx, key)) {
    return (ctx as Record<string, unknown>)[key] as T | undefined;
  }
  return undefined;
}

function useActiveLocale(ctx: DshClientContext, override?: string): string {
  const [activeLocale, setActiveLocale] = React.useState<string>(() =>
    override ?? readActiveLocale(ctx),
  );

  React.useEffect(() => {
    if (override) {
      setActiveLocale(override);
      return;
    }
    setActiveLocale(readActiveLocale(ctx));
    if (typeof ctx.locale?.subscribe !== "function") {
      return;
    }
    const unsub = ctx.locale.subscribe(() => {
      setActiveLocale(readActiveLocale(ctx));
    });
    return () => {
      if (typeof unsub === "function") unsub();
    };
  }, [ctx, override]);

  return activeLocale;
}

export async function apply(
  ctx: DshClientContext,
): Promise<() => Promise<void>> {
  const disposers: Array<() => void | Promise<void>> = [];

  if (typeof ctx.locale?.register === "function") {
    const dEn = ctx.locale.register(PLUGIN_ID, "en", FLAT_LOCALE_BUNDLES.en);
    const dZh = ctx.locale.register(PLUGIN_ID, "zh", FLAT_LOCALE_BUNDLES.zh);
    if (typeof dEn === "function") disposers.push(dEn);
    if (typeof dZh === "function") disposers.push(dZh);
  }

  let disposeRemote: (() => void | Promise<void>) | undefined;
  if (typeof ctx.remote?.$mount === "function") {
    const maybeDispose = await ctx.remote.$mount(TYPERT_REMOTE);
    if (typeof maybeDispose === "function") {
      disposeRemote = maybeDispose;
    }
  }

  let cleanedUp = false;

  const disposeMainBusyStyle = mountAcpTriggerBusyStyle(
    typeof document !== "undefined" ? document : undefined,
  );
  if (disposeMainBusyStyle) {
    disposers.push(disposeMainBusyStyle);
  }
  const mountedOwnerDocs = new Set<Document>();
  const ensureOwnerDocBusyStyle = (doc: Document | null | undefined) => {
    if (
      !doc ||
      (typeof document !== "undefined" && doc === document) ||
      mountedOwnerDocs.has(doc) ||
      cleanedUp
    ) {
      return;
    }
    const dispose = mountAcpTriggerBusyStyle(doc);
    if (dispose) {
      mountedOwnerDocs.add(doc);
      disposers.push(() => {
        mountedOwnerDocs.delete(doc);
        dispose();
      });
    }
  };

  let modelDirectoriesSvc = readOptionalClientService<DshModelDirectoriesServiceLike>(
    ctx,
    "modelDirectories",
  );
  let detachModelPickerHook: (() => void) | null = null;
  const attachModelPickerRefreshHook = (
    svc: DshModelDirectoriesServiceLike | undefined,
  ) => {
    detachModelPickerHook?.();
    detachModelPickerHook = null;
    if (!svc) return;

    const refreshDshCatalog = () => {
      if (typeof svc.refreshCatalog === "function") {
        void Promise.resolve(svc.refreshCatalog()).catch(() => {});
        return;
      }
      if (typeof svc.catalog?.refresh === "function") {
        try {
          svc.catalog.refresh();
        } catch {
          // Ignore DSH 0.3 catalog refresh errors
        }
      }
    };

    const triggerRefresh = (force: boolean) => {
      if (cleanedUp) return;
      const api = resolveRemoteApi(ctx);
      if (!api?.refreshRemoteServers) return;
      void api
        .refreshRemoteServers(force ? { force: true } : undefined)
        .then((res) => {
          if (!cleanedUp && res.changed) {
            refreshDshCatalog();
          }
        })
        .catch(() => {});
    };

    const cleanups: Array<() => void> = [];

    // Trigger 3a (DSH 0.4): background refresh whenever the user opens/renders the model picker.
    if (typeof svc.pickerGroups === "function") {
      const originalPickerGroups = svc.pickerGroups.bind(svc);
      const hadOwn = Object.prototype.hasOwnProperty.call(svc, "pickerGroups");
      const ownDescriptor = hadOwn
        ? Object.getOwnPropertyDescriptor(svc, "pickerGroups")
        : undefined;
      svc.pickerGroups = (groups: readonly unknown[]) => {
        triggerRefresh(false);
        return originalPickerGroups(groups);
      };
      cleanups.push(() => {
        if (hadOwn && ownDescriptor) {
          Object.defineProperty(svc, "pickerGroups", ownDescriptor);
        } else {
          delete svc.pickerGroups;
        }
      });
    } else if (typeof svc.directoryFor === "function") {
      // Trigger 3b (DSH 0.3): hook directoryFor() and its ModelDirectory.load()
      // because DSH 0.3.x exposes directoryFor(sessionId) instead of pickerGroups().
      const originalDirectoryFor = svc.directoryFor.bind(svc);
      const hadOwn = Object.prototype.hasOwnProperty.call(svc, "directoryFor");
      const ownDescriptor = hadOwn
        ? Object.getOwnPropertyDescriptor(svc, "directoryFor")
        : undefined;
      const wrappedDirs = new WeakSet<object>();
      svc.directoryFor = (sessionId: string) => {
        const dir = originalDirectoryFor(sessionId);
        if (dir && typeof dir === "object" && !wrappedDirs.has(dir)) {
          wrappedDirs.add(dir);
          if (typeof dir.load === "function") {
            const originalLoad = dir.load.bind(dir);
            dir.load = () => {
              triggerRefresh(false);
              return originalLoad();
            };
          }
        }
        return dir;
      };
      cleanups.push(() => {
        if (hadOwn && ownDescriptor) {
          Object.defineProperty(svc, "directoryFor", ownDescriptor);
        } else {
          delete svc.directoryFor;
        }
      });
    }

    // Trigger 4 (DSH 0.4 + 0.3): background refresh when an acp-ar-* provider errors.
    if (typeof svc.catalogState?.subscribe === "function") {
      let lastErrorSignature = "";
      const checkCatalogErrors = () => {
        const snap = svc.catalogState?.getSnapshot?.();
        const failing = (snap?.groups ?? [])
          .filter(
            (g) =>
              typeof g?.provider === "string" &&
              g.provider.startsWith("acp-ar-") &&
              Boolean(g.error),
          )
          .map((g) => `${g.provider}:${String(g.error)}`)
          .sort()
          .join("|");
        if (failing && failing !== lastErrorSignature) {
          lastErrorSignature = failing;
          triggerRefresh(true);
        } else if (!failing) {
          lastErrorSignature = "";
        }
      };
      const unsub = svc.catalogState.subscribe(checkCatalogErrors);
      if (typeof unsub === "function") {
        cleanups.push(unsub);
      }
    } else if (typeof svc.catalog?.store?.subscribe === "function") {
      let lastErrorSignature = "";
      const checkCatalogFailures = () => {
        const snap = svc.catalog?.store?.getSnapshot?.();
        const failing = (snap?.value?.failures ?? [])
          .filter(
            (f) =>
              typeof f?.provider === "string" &&
              f.provider.startsWith("acp-ar-") &&
              Boolean(f.error),
          )
          .map((f) => `${f.provider}:${String(f.error)}`)
          .sort()
          .join("|");
        if (failing && failing !== lastErrorSignature) {
          lastErrorSignature = failing;
          triggerRefresh(true);
        } else if (!failing) {
          lastErrorSignature = "";
        }
      };
      const unsub = svc.catalog.store.subscribe(checkCatalogFailures);
      if (typeof unsub === "function") {
        cleanups.push(unsub);
      }
    }

    detachModelPickerHook = () => {
      for (const fn of cleanups) {
        try {
          fn();
        } catch {
          // Ignore cleanup errors
        }
      }
    };
  };

  attachModelPickerRefreshHook(modelDirectoriesSvc);
  disposers.push(() => {
    detachModelPickerHook?.();
    detachModelPickerHook = null;
  });

  if (typeof ctx.inject === "function") {
    const disposeModelDirsInject = ctx.inject(["modelDirectories"], (subCtx) => {
      modelDirectoriesSvc =
        readOptionalClientService<DshModelDirectoriesServiceLike>(
          subCtx,
          "modelDirectories",
        ) ??
        readOptionalClientService<DshModelDirectoriesServiceLike>(
          ctx,
          "modelDirectories",
        );
      attachModelPickerRefreshHook(modelDirectoriesSvc);
      return () => {
        modelDirectoriesSvc = readOptionalClientService<DshModelDirectoriesServiceLike>(
          ctx,
          "modelDirectories",
        );
        attachModelPickerRefreshHook(modelDirectoriesSvc);
      };
    });
    if (typeof disposeModelDirsInject === "function") {
      disposers.push(disposeModelDirsInject);
    }
  }

  const SlotComponent = (props: SlotViewProps) => {
    const activeLocale = useActiveLocale(ctx, props.locale);

    const api = React.useMemo(
      () => props.api ?? resolveRemoteApi(ctx),
      [props.api],
    );

    const bundle = getLocaleBundle(activeLocale);

    // When plugin manager renders a card subtitle (`view: "summary"`),
    // return ONLY a single-line description — never the full settings form.
    if (props.view === "summary") {
      return React.createElement(
        "span",
        { "data-testid": "agent-remote-summary" },
        bundle.meta.description,
      );
    }

    if (!api) {
      return React.createElement(
        "div",
        { "data-testid": "agent-remote-no-rpc" },
        "Agent Share host RPC is unavailable.",
      );
    }

    const navigation = ctx.get?.("pluginNavigation") as { openBundle?(name: string): void } | undefined;
    return React.createElement(AgentRemoteSettingsPage, {
      onOpenRemoteSettings: navigation?.openBundle
        ? () => navigation.openBundle?.("ds-harness-remote")
        : undefined,
      api,
      locale: activeLocale,
    });
  };

  if (ctx.slots) {
    const disposePermission = installNativePermission(
      ctx.slots,
      async () => (await resolveRemoteApi(ctx)?.getState())?.syncedEntryIds ?? [],
      sessionId => modelDirectoriesSvc?.directoryFor?.(sessionId),
    );
    if (disposePermission) disposers.push(disposePermission);

    const disposeBundleConfig = ctx.slots.inject("plugins.bundle.config", () =>
      ctx.slots!.register(
        {
          name: "plugins.bundle.config",
          key: PLUGIN_ID,
        },
        SlotComponent,
      ),
    );
    if (typeof disposeBundleConfig === "function") {
      disposers.push(disposeBundleConfig);
    }

    // The conversation can render in a separate document from the plugin.
    if (typeof window !== "undefined" && window.parent && window.parent !== window) {
      const disposeFrameStyle = ctx.slots.inject("conversation.input.left", () =>
        ctx.slots!.register(
          { name: "conversation.input.left", id: `${PLUGIN_ID}#acp-style`, order: 50 },
          () => <span hidden ref={node => ensureOwnerDocBusyStyle(node?.ownerDocument)} />,
        ),
      );
      if (typeof disposeFrameStyle === "function") disposers.push(disposeFrameStyle);
    }
  }

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    while (disposers.length > 0) {
      const fn = disposers.pop()!;
      try {
        await fn();
      } catch {
        // Ignore
      }
    }
    if (disposeRemote) {
      try {
        await disposeRemote();
      } catch {
        // Ignore
      }
    }
  };

  // Real Cordis `ctx.effect(setup)` runs `setup()` immediately and invokes returned cleanup on unload!
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => cleanup());
  }

  return cleanup;
}

export {
  AgentRemoteSettingsPage,
  FLAT_LOCALE_BUNDLES,
  LOCALE_BUNDLES,
  TYPERT_REMOTE,
  getLocaleBundle,
};
