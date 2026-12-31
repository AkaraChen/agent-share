import * as fs from "node:fs";
import * as path from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";
import { Window } from "happy-dom";
import * as React from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { buildDirectShareUri } from "../src/shared/share-uri.ts";
import type {
  AgentRemoteRpcApi,
  DshRemoteDeviceInfo,
  PluginStateSnapshot,
  RemoteServerInput,
  SuggestLocalPortsInput,
  SuggestedLocalPorts,
} from "../src/shared/types.ts";
import type { RemoteResult } from "../src/typert/contract.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const CLIENT_BUNDLE_PATH = path.join(PKG_DIR, "dist/client.js");

function createMockDshPrimitives() {
  const Button = React.forwardRef<
    HTMLButtonElement,
    {
      variant?: string;
      size?: string;
      icon?: React.ReactNode;
      children?: React.ReactNode;
    } & React.ButtonHTMLAttributes<HTMLButtonElement>
  >(({ variant = "ghost", size = "md", icon, children, ...rest }, ref) =>
    React.createElement(
      "button",
      {
        ref,
        "data-dsh-primitive": "Button",
        "data-variant": variant,
        "data-size": size,
        ...rest,
      },
      icon,
      children,
    ),
  );
  Button.displayName = "MockDshButton";

  function Switch({
    checked,
    onChange,
    label,
    disabled,
    title,
    className,
  }: {
    checked: boolean;
    onChange: (next: boolean) => void;
    label: string;
    disabled?: boolean;
    title?: string;
    className?: string;
  }) {
    return React.createElement("button", {
      type: "button",
      role: "switch",
      "aria-checked": checked,
      "aria-label": label,
      "data-dsh-primitive": "Switch",
      disabled,
      title,
      className,
      onClick: () => onChange(!checked),
    });
  }

  const Input = React.forwardRef<
    HTMLInputElement,
    {
      icon?: React.ReactNode;
    } & React.InputHTMLAttributes<HTMLInputElement>
  >(({ icon, ...rest }, ref) =>
    React.createElement(
      "span",
      { "data-dsh-primitive": "Input" },
      icon,
      React.createElement("input", { ref, ...rest }),
    ),
  );
  Input.displayName = "MockDshInput";

  function SegmentedControl<Value extends string>({
    id,
    value,
    options,
    onChange,
    label,
    disabled,
    className,
  }: {
    id: string;
    value: Value;
    options: readonly {
      value: Value;
      label: string;
      disabled?: boolean;
      title?: string;
    }[];
    onChange: (next: Value) => void;
    label: string;
    disabled?: boolean;
    className?: string;
  }) {
    return React.createElement(
      "div",
      {
        role: "tablist",
        "aria-label": label,
        "data-dsh-primitive": "SegmentedControl",
        className,
      },
      options.map((opt) =>
        React.createElement(
          "button",
          {
            key: opt.value,
            id: `${id}-${opt.value}`,
            type: "button",
            role: "tab",
            "aria-selected": value === opt.value,
            disabled: disabled || opt.disabled,
            title: opt.title,
            onClick: () => {
              if (opt.value !== value) onChange(opt.value);
            },
          },
          opt.label,
        ),
      ),
    );
  }

  function Tag({
    tone = "outline",
    className,
    children,
  }: {
    tone?: string;
    className?: string;
    children?: React.ReactNode;
  }) {
    return React.createElement(
      "span",
      {
        "data-dsh-primitive": "Tag",
        "data-tone": tone,
        className,
      },
      children,
    );
  }

  function Modal({
    open,
    onClose,
    title,
    closeLabel,
    description,
    children,
    footer,
  }: {
    open: boolean;
    onClose: () => void;
    title: string;
    closeLabel?: string;
    description?: string;
    children?: React.ReactNode;
    footer?: React.ReactNode;
  }) {
    React.useEffect(() => {
      if (!open) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, [open, onClose]);

    if (!open) return null;
    return React.createElement(
      "div",
      {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": title,
        "data-dsh-primitive": "Modal",
      },
      React.createElement(
        "div",
        null,
        React.createElement("h3", null, title),
        description ? React.createElement("p", null, description) : null,
        closeLabel
          ? React.createElement(
              "button",
              { type: "button", "aria-label": closeLabel, onClick: onClose },
              closeLabel,
            )
          : null,
      ),
      children,
      footer,
    );
  }

  function StateDot({
    state,
    size,
    className,
    appearance,
  }: {
    state: string;
    size?: number;
    className?: string;
    appearance?: string;
  }) {
    return React.createElement("span", {
      "aria-hidden": "true",
      "data-dsh-primitive": "StateDot",
      "data-state": state,
      "data-size": size,
      "data-appearance": appearance,
      className,
    });
  }

  const makeMockIcon = (iconName: string) =>
    function MockIcon({ size = 14 }: { size?: number | string }) {
      return React.createElement("svg", {
        "data-dsh-icon": iconName,
        width: size,
        height: size,
      });
    };

  return {
    Button,
    Switch,
    Input,
    SegmentedControl,
    SegmentedTabs: undefined,
    Tag,
    Modal,
    StateDot,
    IconCopyOutlineRegular: makeMockIcon("Copy"),
    IconLinkOutlineRegular: makeMockIcon("Link"),
    IconCheckOutlineRegular: makeMockIcon("Check"),
  };
}

const mockDshPrimitives = createMockDshPrimitives();

mock.module("@deepseek-ai/dsh-client-ui-primitives/client", () => mockDshPrimitives);

beforeAll(() => {
  const proc = Bun.spawnSync(["bun", "run", "scripts/build.ts"], {
    cwd: PKG_DIR,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `dsh-plugin build failed (exit ${proc.exitCode}):\n${proc.stderr.toString("utf8")}`,
    );
  }
});

let domWindow: Window | null = null;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value };
}

const optionalRpcStubs = {
  async listLocalAgentModels() { return []; },
  async createAgentShareInvite(): Promise<never> { throw new Error("Unsupported"); },
  async acceptAgentShareInvite(): Promise<never> { throw new Error("Unsupported"); },
};

function createMockTypertRemoteNamespace(initial: PluginStateSnapshot) {
  let state: PluginStateSnapshot = structuredClone(initial);
  const calls: string[] = [];
  const namespace = {
    async getState(): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push("getState");
      return ok(structuredClone(state));
    },
    async setBinaryPath(binaryPath: string): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`setBinaryPath:${binaryPath}`);
      state = {
        ...state,
        settings: { ...state.settings, binaryPath },
        binary: { ...state.binary, binaryPath, state: "ready", source: "custom" },
      };
      return ok(structuredClone(state));
    },
    async ensureBinary(): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push("ensureBinary");
      state = {
        ...state,
        binary: { ...state.binary, state: "ready", percent: 100 },
      };
      return ok(structuredClone(state));
    },
    async updateLocalServer(
      patch: Parameters<AgentRemoteRpcApi["updateLocalServer"]>[0],
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`updateLocalServer:${JSON.stringify(patch)}`);
      const running = (patch.enabled ?? state.settings.localServer.enabled) ||
        (patch.remoteEnabled ?? state.settings.localServer.remoteEnabled);
      state = {
        ...state,
        settings: {
          ...state.settings,
          localServer: { ...state.settings.localServer, ...patch },
        },
        localServer: {
          ...state.localServer,
          status: running
            ? "running"
            : "stopped",
          webUrl: running
            ? `http://${patch.baseIp ?? state.settings.localServer.baseIp}:${patch.webPort ?? state.settings.localServer.webPort}`
            : null,
        },
      };
      return ok(structuredClone(state));
    },
    async suggestLocalPorts(
      input: SuggestLocalPortsInput,
    ): Promise<RemoteResult<SuggestedLocalPorts>> {
      calls.push(`suggestLocalPorts:${JSON.stringify(input)}`);
      const preferredSsh = input.preferredSshPort ?? 2222;
      const preferredWeb = input.preferredWebPort ?? 3000;
      // Simulate default SSH port 2222 being occupied so auto-shift is exercised
      const sshPort = preferredSsh === 2222 ? 2223 : preferredSsh;
      const webPort = preferredWeb === sshPort ? preferredWeb + 1 : preferredWeb;
      return ok({
        baseIp: input.baseIp,
        ipBindable: true,
        sshPort,
        webPort,
        sshPortChanged: sshPort !== preferredSsh,
        webPortChanged: webPort !== preferredWeb,
      });
    },
    async probeLocalAgents(): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push("probeLocalAgents");
      return ok(structuredClone(state));
    },
    async saveRemoteServer(
      input: RemoteServerInput,
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`saveRemoteServer:${input.name}`);
      const id = input.id ?? input.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
      const nextCard = {
        id,
        name: input.name,
        enabled: input.enabled,
        ...(input.transport ? { transport: input.transport } : {}),
        host: input.host,
        ...(input.dshRemoteDeviceId
          ? { dshRemoteDeviceId: input.dshRemoteDeviceId }
          : {}),
        username: input.username ?? "",
        authMode: input.authMode ?? ("password" as const),
        ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
        agents: [],
      };
      const existing = state.settings.remoteServers.filter((c) => c.id !== id);
      state = {
        ...state,
        settings: {
          ...state.settings,
          remoteServers: [...existing, nextCard],
        },
      };
      return ok(structuredClone(state));
    },
    async deleteRemoteServer(id: string): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`deleteRemoteServer:${id}`);
      state = {
        ...state,
        settings: {
          ...state.settings,
          remoteServers: state.settings.remoteServers.filter((c) => c.id !== id),
        },
      };
      return ok(structuredClone(state));
    },
    async toggleRemoteServer(
      id: string,
      enabled: boolean,
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`toggleRemoteServer:${id}:${enabled}`);
      state = {
        ...state,
        settings: {
          ...state.settings,
          remoteServers: state.settings.remoteServers.map((c) =>
            c.id === id ? { ...c, enabled } : c,
          ),
        },
      };
      return ok(structuredClone(state));
    },
    async probeRemoteServer(
      id: string,
      opts?: { trustNewFingerprint?: boolean },
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`probeRemoteServer:${id}:${Boolean(opts?.trustNewFingerprint)}`);
      state = {
        ...state,
        settings: {
          ...state.settings,
          remoteServers: state.settings.remoteServers.map((c) =>
            c.id === id
              ? {
                  ...c,
                  fingerprint: "SHA256:newtrustedfingerprint",
                  fingerprintMismatch: null,
                  lastError: null,
                }
              : c,
          ),
        },
      };
      return ok(structuredClone(state));
    },
    async createAgentShareInvite() {
      return ok({ code: "agent-share:v1:invite-test", expiresAt: Date.now() + 600000 });
    },
    async acceptAgentShareInvite(code: string) {
      if (code !== "invite-test") throw new Error("INVITE_EXPIRED");
      return ok({ hostDeviceId: "friend", hostName: "Shared GPU", fingerprint: "SHA256:verified" });
    },
    async listDshRemoteDevices(): Promise<RemoteResult<DshRemoteDeviceInfo[]>> {
      calls.push("listDshRemoteDevices");
      return ok([
        {
          id: "dev-p2p-1",
          name: "Office GPU",
          online: true,
          platform: "linux",
        },
      ]);
    },
    async installAcpAdapter(): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push("installAcpAdapter");
      state = {
        ...state,
        acpAdapterInstalled: true,
      };
      return ok(structuredClone(state));
    },
    async listLocalAgentModels(id: string) {
      calls.push("listLocalAgentModels:" + id);
      return ok([{ id: "test", name: "Test" }]);
    },
    async createSharedMember(
      input: Parameters<AgentRemoteRpcApi["createSharedMember"]>[0],
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`createSharedMember:${input.username}`);
      if (state.sharedMembers.some(member => member.username === input.username)) throw new Error("Duplicate member");
      const newMember = {
        id: `member-${state.sharedMembers.length + 1}`,
        username: input.username,
        banned: false,
        disabledAgents: input.disabledAgents ?? [],
        shareSecret: `secret-${input.username}-123456789012`,
      };
      state = {
        ...state,
        sharedMembers: [...state.sharedMembers, newMember],
      };
      return ok(structuredClone(state));
    },
    async updateSharedMember(
      input: Parameters<AgentRemoteRpcApi["updateSharedMember"]>[0],
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`updateSharedMember:${JSON.stringify(input)}`);
      state = {
        ...state,
        sharedMembers: state.sharedMembers.map((m) =>
          m.id === input.userId
            ? {
                ...m,
                ...(input.disabledAgents !== undefined
                  ? { disabledAgents: [...input.disabledAgents] }
                  : {}),
                ...(input.enabled !== undefined ? { banned: !input.enabled } : {}),
                ...(input.rotateSecret
                  ? { shareSecret: `rotated-${m.username}-987654321098` }
                  : {}),
              }
            : m,
        ),
      };
      return ok(structuredClone(state));
    },
    async deleteSharedMember(
      userId: string,
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`deleteSharedMember:${userId}`);
      state = {
        ...state,
        sharedMembers: state.sharedMembers.filter((m) => m.id !== userId),
      };
      return ok(structuredClone(state));
    },
  };

  return { namespace, calls };
}

const PATCHED_GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "HTMLButtonElement",
  "KeyboardEvent",
  "Event",
] as const;

let savedGlobals = new Map<string, { existed: boolean; value: unknown }>();

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  domWindow = new Window({ url: "http://localhost/" });
  const g = globalThis as Record<string, unknown>;
  savedGlobals = new Map();
  for (const key of PATCHED_GLOBAL_KEYS) {
    savedGlobals.set(key, { existed: key in g, value: g[key] });
  }
  Object.assign(globalThis, {
    window: domWindow,
    document: domWindow.document,
    navigator: domWindow.navigator,
    HTMLElement: domWindow.HTMLElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    HTMLSelectElement: domWindow.HTMLSelectElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
    KeyboardEvent: domWindow.KeyboardEvent,
    Event: domWindow.Event,
  });
  const el = domWindow.document.createElement("div");
  domWindow.document.body.appendChild(el);
  container = el as unknown as HTMLDivElement;
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  if (domWindow) {
    await domWindow.happyDOM.close();
    domWindow = null;
  }
  container = null;
  const g = globalThis as Record<string, unknown>;
  for (const [key, prev] of savedGlobals.entries()) {
    if (prev.existed) {
      g[key] = prev.value;
    } else {
      delete g[key];
    }
  }
  savedGlobals.clear();
});

function setInputValue(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    domWindow!.HTMLInputElement.prototype,
    "value",
  )?.set;
  if (nativeSetter) {
    nativeSetter.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(
    new domWindow!.Event("input", { bubbles: true }) as unknown as Event,
  );
  input.dispatchEvent(
    new domWindow!.Event("change", { bubbles: true }) as unknown as Event,
  );
}

describe("Shared member model permissions", () => {
  const find = (selector: string) => container!.querySelector<HTMLElement>(selector);
  const click = async (selector: string) => act(async () => { find(selector)!.click(); });
  const row = (id: string) => `[data-testid="member-agent-toggle-${id}"]`;
  const trigger = (id: string) => row(id) + " .ar-model-trigger";
  const status = (id: string) => find(row(id) + " .ar-model-status")?.textContent;
  const checked = () => container!.querySelectorAll(".ar-model-options input:checked").length;
  const save = '[data-testid="member-modal-save"]';
  const disabled = () => (find(save) as HTMLButtonElement).disabled;
  const edit = '[data-testid="member-edit-a"]';
  const all = ".ar-model-actions button:first-child";
  const clear = ".ar-model-actions button:last-child";

  async function renderMembers(layout: string, initial?: string[], remoteEnabled = false,
    setup?: (state: PluginStateSnapshot) => void) {
    const { AgentRemoteSettingsPage } = await import("../src/client/settings-page.tsx");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");
    const { createRoot } = await import("react-dom/client");
    domWindow!.localStorage.setItem("dsh-agent-share.settings.layout", layout);
    const calls: string[] = [];
    const models = [
      { id: "astra", name: "Astra" }, { id: "sol", name: "Sol" },
      ...Array.from({ length: 5 }, (_, i) => ({ id: "model-" + i, name: "Nova " + i })),
    ];
    const state: PluginStateSnapshot = {
      settings: { localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG, enabled: true, remoteEnabled }, remoteServers: [] },
      binary: {
        state: "ready", binaryPath: "/agent-remote", version: "latest", source: "cache",
        downloadedBytes: 0, totalBytes: null, percent: 100, error: null,
      },
      localServer: {
        status: "running", pid: null, webUrl: null, sshAddress: null, sshFingerprint: null,
        initialAdminPassword: null, error: null,
        agents: ["Pi", "Codex", "Other"].map(name => ({
          name, id: name.toLowerCase(), via: "executable", version: "1",
        })),
      },
      acpAdapterInstalled: true, acpAdapterRecommendedSpec: "test", syncedEntryIds: [],
      dshRemoteHost: { installed: true, registered: true, gatewayReady: true, canInvite: true }, dshRemoteClient: { available: false },
      networkInterfaces: [], sharedMembers: [],
    };
    if (initial) {
      state.sharedMembers.push({
        id: "a", username: "alice", banned: false, disabledAgents: [], shareSecret: null, allowedModels: { pi: initial },
      });
    }
    setup?.(state);
    const api: Partial<AgentRemoteRpcApi> = {
      async getState() { return state; },
      async listDshRemoteDevices() { return []; },
      async acceptAgentShareInvite() {
        calls.push("accept");
        return { hostDeviceId: "lab", hostName: "Lab", fingerprint: "SHA256:verified" };
      },
      async saveRemoteServer() { calls.push("save"); return state; },
      async listLocalAgentModels(agent: string) {
        calls.push(agent);
        return agent === "pi" ? models : agent === "codex" ? models.slice(0, 6) : [];
      },
      async createAgentShareInvite(input) {
        calls.push(JSON.stringify(input));
        return { code: "agent-share:v1:test", expiresAt: Date.now() + 60_000 };
      },
      async createSharedMember(input) {
        state.sharedMembers.push({ id: "a", banned: false, disabledAgents: [], shareSecret: null, ...input });
        return { ...state };
      },
      async updateSharedMember(input) {
        state.sharedMembers[0]!.allowedModels = input.allowedModels;
        return { ...state };
      },
    };
    root = createRoot(container!);
    await act(async () => root!.render(React.createElement(AgentRemoteSettingsPage, { api: api as AgentRemoteRpcApi, locale: "zh" })));
    return { calls, state };
  }

  const add = '[data-testid="add-shared-member-btn"]';
  const addServer = '[data-testid="add-remote-server-btn"]';
  const hostInput = () => find("#ar-remote-host") as HTMLInputElement;
  const makeCode = (expiresAt = Date.now() + 60_000) => "agent-share:v1:" + Buffer.from(JSON.stringify({
    code: "demo", target: "设备", fingerprint: "SHA256:" + "A".repeat(43), token: "t".repeat(43), expiresAt,
  })).toString("base64url");
  const paste = async (value: string) => {
    const event = new domWindow!.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => value } });
    await act(async () => { hostInput().dispatchEvent(event as unknown as Event); });
    expect(event.defaultPrevented).toBe(true);
  };

  it.each(["inline", "tabs"])("pastes direct links with agent-share as username or hostname (%s)", async layout => {
    const { calls } = await renderMembers(layout, undefined, false, state => {
      state.dshRemoteClient = { available: true, canAcceptInvite: true };
    });
    await click(addServer);
    for (const [username, host] of [["agent-share", "192.0.2.12"], ["alice", "agent-share"]] as const) {
      const password = "demo-" + username;
      await paste(buildDirectShareUri({ username, password, host, sshPort: 2222 }));
      expect(hostInput().value).toBe(host + ":2222");
      expect((find("#ar-remote-user") as HTMLInputElement).value).toBe(username);
      expect((find("#ar-remote-password") as HTMLInputElement).value).toBe(password);
      expect((find('[data-testid="remote-modal-save"]') as HTMLButtonElement).disabled).toBe(false);
    }
    await click('[data-testid="remote-modal-save"]');
    expect(calls).toEqual(["save"]);
  });

  it.each(["inline", "tabs"])("routes share codes to masked confirmation before redeeming (%s)", async layout => {
    const code = makeCode();
    Object.defineProperty(domWindow!.navigator, "clipboard", { value: { readText: async () => code } });
    const { calls } = await renderMembers(layout, undefined, false, state => {
      state.dshRemoteClient = { available: true, canAcceptInvite: true };
    });
    for (const action of ["paste", "button", "input"]) {
      await click(addServer);
      if (action === "paste") await paste("  " + code + "  ");
      if (action === "button") await click('[data-testid="remote-paste-uri-btn"]');
      if (action === "input") await act(async () => setInputValue(hostInput(), code));
      expect(hostInput()).toBeNull();
      const field = find("#ar-friend-code") as HTMLInputElement;
      expect(field.type).toBe("password");
      expect(field.value === code).toBe(true);
      expect(container!.textContent).not.toContain(code);
      expect(find('[data-testid="remote-modal-save"]')).toBeNull();
      expect(calls).toEqual([]);
      if (action !== "input") await click('[data-testid="remote-modal-cancel"]');
    }
    await click('[data-testid="accept-invite"]');
    expect(calls).toEqual(["accept"]);
    expect((find("#ar-remote-dsh-device") as HTMLSelectElement).value).toBe("lab");
  });

  it.each(["inline", "tabs"])("blocks editing, unsupported and malformed codes without echo (%s)", async layout => {
    const { calls } = await renderMembers(layout, undefined, false, state => {
      state.dshRemoteClient = { available: true, canAcceptInvite: false };
      state.settings.remoteServers.push({ id: "lab", name: "Lab", host: "old:2222", username: "alice",
        authMode: "password", enabled: false, agents: [] });
    });
    await click(addServer);
    for (const [value, message] of [[makeCode(), "ds-harness-remote"], [makeCode(1), "已过期"],
      ["agent-share:v1:bad", "完整"], ["agent-share:v2:future", "完整"]] as const) {
      await paste(value);
      expect(hostInput().value).toBe("");
      expect(find('[role="alert"]')?.textContent).toContain(message);
      expect(container!.textContent).not.toContain(value);
    }
    await click('[data-testid="remote-modal-cancel"]');
    await click('[data-testid="remote-edit-lab"]');
    await paste(makeCode());
    expect(hostInput().value).toBe("old:2222");
    expect(find('[role="alert"]')?.textContent).toContain("添加连接");
    const alias = find("#ar-remote-name") as HTMLInputElement;
    await act(async () => setInputValue(alias, makeCode()));
    expect(alias.value).toBe("Lab");
    expect((find('[data-testid="remote-modal-save"]') as HTMLButtonElement).disabled).toBe(true);
    expect(calls).toEqual([]);
  });

  it.each(["inline", "tabs"])("only offers Remote when IP is off (%s)", async layout => {
    await renderMembers(layout, undefined, true, state => { state.settings.localServer.enabled = false; });
    await click(add);
    expect(find('[data-testid="member-create-invite"]')).toBeTruthy();
    expect(find("#ar-member-transport-direct")).toBeNull();
    expect(find("#ar-member-username")).toBeNull();
    expect(find(save)).toBeNull();
  });

  for (const gatewayReady of [false, true]) {
    it.each(["inline", "tabs"])(`shows why Remote cannot invite, keeps device editing, gatewayReady=${gatewayReady} (%s)`, async layout => {
      await renderMembers(layout, ["sol"], true, state => {
        state.settings.localServer.enabled = false;
        state.dshRemoteHost = { installed: true, registered: true, gatewayReady, canInvite: false };
        state.sharedMembers[0]!.isDevice = true;
      });
      expect(find('[data-testid="local-remote-row"] [data-state]')?.dataset.state).toBe(gatewayReady ? "done" : "error");
      expect(find('[data-testid="remote-host-help"]')?.textContent).toContain(gatewayReady ? "已授权设备" : "升级本机");
      expect((find(add) as HTMLButtonElement).disabled).toBe(true);
      await click(edit);
      expect(find(save)).toBeTruthy();
      expect(find("#ar-member-username")).toBeNull();
      expect(status("pi")).toContain("1");
    });
  }

  it.each(["inline", "tabs"])("keeps IP available with an incompatible Remote gateway (%s)", async layout => {
    await renderMembers(layout, undefined, true, state => {
      state.dshRemoteHost = { installed: true, registered: true, gatewayReady: false, canInvite: false };
    });
    expect(find('[data-testid="local-ssh-row"] [data-state]')?.dataset.state).toBe("done");
    await click(add);
    expect(find("#ar-member-username")).toBeTruthy();
    expect(find("#ar-member-transport-dsh-remote-p2p")).toBeNull();
  });

  it.each(["inline", "tabs"])("submits and locks the Remote member tree (%s)", async layout => {
    const { calls } = await renderMembers(layout, undefined, true);
    await click('[data-testid="add-shared-member-btn"]');
    await click("#ar-member-transport-dsh-remote-p2p");
    expect(find("#ar-member-username")).toBeNull();
    await click(row("codex") + " [role=switch]");
    await click(trigger("pi"));
    await click(clear);
    const generate = '[data-testid="member-create-invite"]';
    expect((find(generate) as HTMLButtonElement).disabled).toBe(true);
    await click('input[value="sol"]');
    await click(generate);
    expect(JSON.parse(calls.at(-1)!)).toEqual({ allowedAgents: ["pi", "other"], allowedModels: { pi: ["sol"] } });
    expect((find(trigger("pi")) as HTMLButtonElement).disabled).toBe(true);
    expect(find('[data-testid="member-copy-invite"]')).toBeTruthy();
  });

  it.each(["inline", "tabs"])("opens one row and selects across filtered results (%s)", async layout => {
    const { calls, state } = await renderMembers(layout);
    await click('[data-testid="add-shared-member-btn"]');
    await act(async () => setInputValue(find("#ar-member-username") as HTMLInputElement, "alice"));
    expect(calls).toEqual([]);
    expect(status("pi")).toBe("全部");
    expect(find(trigger("pi"))?.getAttribute("aria-expanded")).toBe("false");
    await click(row("pi") + " .ar-model-agent-name");
    expect(find(trigger("pi"))?.getAttribute("aria-expanded")).toBe("true");
    expect(find(trigger("pi"))?.getAttribute("aria-controls")).toBe("ar-models-pi");
    expect(find("#ar-models-pi")?.closest("form")).toBeTruthy();
    expect(container!.querySelectorAll('[role="dialog"]')).toHaveLength(layout === "tabs" ? 1 : 0);
    expect(find('#ar-models-pi [id^="ar-model-mode-"]')).toBeNull();
    expect(checked()).toBe(7);
    expect(find(".ar-model-actions")?.textContent).toBe("清空");
    expect(find(".ar-model-options code")).toBeNull();
    expect(find('.ar-model-options label[title="astra"]')?.textContent).toBe("Astra");

    // Searching by name or ID never narrows the scope of selection changes.
    const search = find('input[type="search"]') as HTMLInputElement;
    await act(async () => setInputValue(search, "NOVA 3"));
    expect(find(".ar-model-options")?.textContent).toBe("Nova 3");
    await act(async () => setInputValue(search, "MODEL-4"));
    expect(find(".ar-model-options")?.textContent).toBe("Nova 4");
    await click(".ar-model-options label");
    expect(status("pi")).toBe("6 / 7");
    expect(find(".ar-model-actions")?.textContent).toBe("全部清空");
    await act(async () => setInputValue(search, ""));
    expect(checked()).toBe(6);
    await click('input[value="model-4"]');
    expect(status("pi")).toBe("全部");
    await act(async () => setInputValue(search, "astra"));
    await click(clear);
    expect(status("pi")).toBe("未选");
    expect(find('[role="alert"]')?.textContent).toBe("至少选择 1 个模型，或直接关闭该 Agent");
    expect(disabled()).toBe(true);
    await click(row("codex"));
    expect(find("#ar-models-pi")).toBeNull();
    expect(disabled()).toBe(true);
    expect(find('input[type="search"]')).toBeNull();
    expect(find(".ar-model-toolbar > span")?.textContent).toBe("已开放全部模型");
    await click('input[value="sol"]');
    expect(find(".ar-model-toolbar > span")?.textContent).toBe("已选 5 个模型");
    await click('input[value="sol"]');
    expect(status("codex")).toBe("全部");

    // Using a switch does not open its row or collapse an unrelated one.
    await click(row("pi") + " [role=switch]");
    expect(status("pi")).toBeUndefined();
    expect((find(trigger("pi")) as HTMLButtonElement).disabled).toBe(true);
    expect(disabled()).toBe(false);
    await click(row("pi") + " [role=switch]");
    expect(disabled()).toBe(true);
    expect(find("#ar-models-codex")).toBeTruthy();
    await click(trigger("other"));
    expect(status("other")).toBe("默认");
    expect(find("#ar-models-other")?.textContent).toBe("该 Agent 未提供可选模型列表");
    await click(row("pi") + " .ar-model-chevron");
    expect(calls).toEqual(["pi", "codex", "other"]);
    expect(checked()).toBe(0);
    await click('input[value="astra"]');
    await click('input[value="sol"]');
    expect(status("pi")).toBe("2 / 7");
    expect(disabled()).toBe(false);
    await click(save);
    expect(state.sharedMembers[0]?.allowedModels).toEqual({ pi: ["astra", "sol"] });
    const tags = find(".ar-access-agents")!;
    expect(tags.textContent).toContain("Codex");
    expect(tags.querySelector('[title="astra, sol"]')?.textContent).toBe("Pi (2)");
  });

  it.each(["inline", "tabs"])("clears the saved restriction on bulk or manual select-all (%s)", async layout => {
    const { state } = await renderMembers(layout, ["astra", "sol"]);
    await click(edit);
    expect(status("pi")).toBe("2 个");
    await click(trigger("pi"));
    expect(checked()).toBe(2);
    await click(all);
    expect(checked()).toBe(7);
    expect(status("pi")).toBe("全部");
    await click(save);
    expect(state.sharedMembers[0]?.allowedModels).toEqual({});
    expect(find(".ar-access-agents")?.textContent).not.toContain("Pi (");

    await click(edit);
    await click(trigger("pi"));
    await click('input[value="sol"]');
    expect(status("pi")).toBe("6 / 7");
    await click('input[value="sol"]');
    await click(save);
    expect(state.sharedMembers[0]?.allowedModels).toEqual({});
  });

  it.each(["inline", "tabs"])("loads totals only on expansion and validates retired models (%s)", async layout => {
    const { calls, state } = await renderMembers(layout, ["astra", "sol", "model-0"]);
    await click(edit);
    expect(status("pi")).toBe("3 个");
    expect(calls).toEqual([]);
    await click(trigger("pi"));
    expect(status("pi")).toBe("3 / 7");
    await click(row("pi") + " .ar-model-status");
    expect(find("#ar-models-pi")).toBeNull();
    await click(save);
    expect(state.sharedMembers[0]?.allowedModels).toEqual({ pi: ["astra", "sol", "model-0"] });

    // A saved model can disappear between edits. Count only live checkboxes.
    state.sharedMembers[0]!.allowedModels = { pi: ["retired"] };
    await click(edit);
    await click(trigger("pi"));
    expect(disabled()).toBe(true);
    await click(all);
    expect(disabled()).toBe(false);
    await click(save);
    expect(state.sharedMembers[0]?.allowedModels).toEqual({});
  });
});

const remoteGateways = [
  ["0.3.0-rc.4", "remote."],
  ["0.4.0-rc.1", "remote:"],
];

describe("dist/client.js ModuleLoader bundle & native DSH UI contracts", () => {
  it("does not inject a placeholder into the chat input from an iframe", async () => {
    const frame = document.createElement("iframe");
    frame.srcdoc = "<!doctype html>";
    document.body.appendChild(frame);
    const child = frame.contentWindow!;
    expect(child.parent).not.toBe(child);
    const slots: string[] = [];
    const registrations: unknown[] = [];
    let apply!: typeof import("../src/client/index.tsx").apply;
    Object.assign(child, {
      __ModuleLoader__: {
        load({ factory }: { factory: (load: (id: string) => unknown) => { apply: typeof apply } }) {
          apply = factory(id => id === "react" ? React : mockDshPrimitives).apply;
        },
      },
    });
    new Function("window", "document", fs.readFileSync(CLIENT_BUNDLE_PATH, "utf8"))(child, child.document);
    const cleanup = await apply({
      slots: {
        inject(name, setup) { slots.push(name); return setup(); },
        register(options) { registrations.push(options.id); },
      },
    });
    try {
      expect(slots).toContain("plugins.bundle.config");
      expect(registrations).not.toContain("dsh-agent-share#acp-style");
      expect(slots).not.toContain("conversation.input.left");
    } finally {
      await cleanup();
    }
  });

  it.each(remoteGateways)("DSH %s (%s) loads dist/client.js with ONLY react + dsh-client-ui-primitives/client, zero fabricated tokens or light hex fallbacks, and enforces progressive disclosure", async (_version, prefix) => {
    expect(fs.existsSync(CLIENT_BUNDLE_PATH)).toBe(true);
    const bundleSource = fs.readFileSync(CLIENT_BUNDLE_PATH, "utf8");

    // Static guard 1: ONLY require("react") and require("@deepseek-ai/dsh-client-ui-primitives/client")
    const allowedRequires = new Set([
      "react",
      "@deepseek-ai/dsh-client-ui-primitives/client",
    ]);
    const requires = [
      ...bundleSource.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g),
    ].map((m) => m[1]!);
    expect(requires.length).toBeGreaterThan(0);
    for (const spec of requires) {
      expect(allowedRequires.has(spec)).toBe(true);
    }
    expect(requires).toContain("react");
    expect(requires).toContain("@deepseek-ai/dsh-client-ui-primitives/client");

    // Static guard 2: zero fabricated DSH CSS variables and zero hardcoded light hex colors
    expect(bundleSource).not.toContain("--dsw-alias-bg-surface");
    expect(bundleSource).not.toContain("--dsw-alias-text-primary");
    expect(bundleSource).not.toContain("--dsw-alias-text-on-brand");
    expect(bundleSource).not.toMatch(/#(?:fff|ffffff|f8fafc|0f172a)\b/i);

    const consoleErrors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(" "));
    };

    try {
      let registeredId = "";
      let loadedModule: {
        name: string;
        inject: string[];
        apply: (ctx: Record<string, unknown>) => Promise<() => Promise<void>>;
      } | null = null;

      (domWindow as unknown as Record<string, unknown>).__ModuleLoader__ = {
        load(spec: { id: string; factory: (req: (id: string) => unknown) => unknown }) {
          registeredId = spec.id;
          loadedModule = spec.factory((dep: string) => {
            if (dep === "react") return React;
            if (dep === "@deepseek-ai/dsh-client-ui-primitives/client") {
              return mockDshPrimitives;
            }
            throw new Error(`Unexpected browser require("${dep}")`);
          }) as typeof loadedModule;
        },
      };

      const runner = new Function("window", bundleSource);
      runner(domWindow);

      expect(registeredId).toBe("dsh-agent-share");
      expect(loadedModule).toBeTruthy();
      expect(loadedModule!.inject).toEqual(["remote", "slots", "locale"]);

      const { namespace, calls } = createMockTypertRemoteNamespace({
        hostname: "67010581079e",
        settings: {
          binaryPath: "/opt/agent-remote",
          binaryVersion: "0.1.0",
          localServer: {
            enabled: false,
            baseIp: "127.0.0.1",
            sshPort: 2222,
            webPort: 3000,
            exposeLocalRuntime: false,
          },
          remoteServers: [
            {
              id: "gpu-1",
              name: "GPU Box",
              enabled: true,
              host: "gpu.internal:2222",
              username: "dev",
              authMode: "password",
              fingerprint: "SHA256:oldfp",
              agents: [
                {
                  id: "claude",
                  name: "Claude Code",
                  via: "executable",
                  version: "2.0.0",
                },
              ],
              fingerprintMismatch: {
                expected: "SHA256:oldfp",
                observed: "SHA256:newfp",
              },
            },
            {
              id: "paired",
              name: "haru-local",
              fingerprint: "SHA256:paired",
              transport: "dsh-remote-p2p",
              dshRemoteDeviceId: "01a0ab0e-974b-7001-b970-1d2c511e8ea2",
              host: "dsh-remote://01a0ab0e-974b-7001-b970-1d2c511e8ea2",
              enabled: true,
              username: "",
              authMode: "password",
              agents: [],
            },
          ],
        },
        binary: {
          state: "ready",
          binaryPath: "/opt/agent-remote",
          version: "0.1.0",
          source: "custom",
          downloadedBytes: 100,
          totalBytes: 100,
          percent: 100,
          error: null,
        },
        localServer: {
          status: "stopped",
          pid: null,
          webUrl: null,
          sshAddress: null,
          sshFingerprint: "SHA256:localgatewayfp",
          initialAdminPassword: "secret-first-password",
          error: null,
          agents: [
            {
              id: "claude",
              name: "Claude Code",
              via: "executable",
              version: "2.0.0",
            },
          ],
        },
        acpAdapterInstalled: false,
        acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
        syncedEntryIds: ["ar-local-claude", "ar-gpu-1-claude"],
        dshRemoteHost: {
          installed: true,
          registered: true,
          gatewayReady: true,
          deviceId: "this-host",
          canInvite: true,
        },
        dshRemoteClient: {
          canAcceptInvite: true,
          available: true,
        },
        networkInterfaces: [
          {
            address: "127.0.0.1",
            label: "127.0.0.1",
            interfaceName: "lo",
            kind: "loopback",
          },
          {
            address: "0.0.0.0",
            label: "0.0.0.0",
            interfaceName: "any",
            kind: "any",
          },
          {
            address: "100.100.10.20",
            label: "Tailscale (100.100.10.20 · my-box.ts.net)",
            interfaceName: "tailscale0",
            kind: "tailscale",
            dnsName: "my-box.ts.net",
          },
          {
            address: "192.168.1.88",
            label: "eth0 (192.168.1.88)",
            interfaceName: "eth0",
            kind: "lan",
          },
        ],
        sharedMembers: [
          {
            id: "mem-alice",
            username: "alice",
            banned: false,
            disabledAgents: [],
            shareSecret: "aliceSecretToken24Chars1",
          },
          {
            id: "dsh-test-device",
            username: "DSH abcdef123456",
            deviceName: "Office Mac",
            devicePlatform: "macOS",
            isDevice: true,
            banned: false,
            disabledAgents: [],
            shareSecret: null,
          },
        ],
      });

      let remoteMounted = false;
      let remoteDisposed = false;
      const registeredLocaleDicts: Array<{
        ns: string;
        locale: string;
        dict: Record<string, string>;
      }> = [];
      let activeLocale = "zh";
      const localeSubscribers = new Set<() => void>();
      const activeSlots = new Map<
        string,
        {
          options: Record<string, unknown>;
          component: React.ComponentType<Record<string, unknown>>;
        }
      >();
      const effectCleanups: Array<() => void | Promise<void>> = [];

      let remoteNamespaceService: unknown;
      const remoteObj = new Proxy(
        {
          async $mount(descriptor: { package: string; descriptors: unknown[] }) {
            expect(descriptor.package).toBe("dsh-agent-share");
            expect(descriptor.descriptors.length).toBe(19);
            remoteMounted = true;
            remoteNamespaceService = namespace;
            return async () => {
              remoteDisposed = true;
              remoteNamespaceService = undefined;
            };
          },
        } as Record<string, unknown>,
        {
          get(target, prop, receiver) {
            if (prop === "agentRemote") {
              throw new Error('cannot get property "remote.agentRemote" without inject');
            }
            return Reflect.get(target, prop, receiver);
          },
          has(target, prop) {
            if (prop === "agentRemote") return false;
            return Reflect.has(target, prop);
          },
          getOwnPropertyDescriptor(target, prop) {
            if (prop === "agentRemote") return undefined;
            return Reflect.getOwnPropertyDescriptor(target, prop);
          },
        },
      );

      const copiedClipboard: string[] = [];
      let clipboardReadValue: string | null = "";
      Object.defineProperty(domWindow!.navigator, "clipboard", {
        configurable: true,
        value: {
          async writeText(text: string) {
            copiedClipboard.push(text);
          },
          async readText() {
            if (clipboardReadValue === null) throw new Error("NotAllowedError");
            return clipboardReadValue;
          },
        },
      });

      const openedBundles: string[] = [];
      const applyCleanup = await loadedModule!.apply({
        get(name: string) {
          if (name === "pluginNavigation") return { openBundle: (name: string) => openedBundles.push(name) };
          if (name === `${prefix}agentRemote`) return remoteNamespaceService;
          return undefined;
        },
        locale: {
          register(ns: string, locale: string, dict: Record<string, string>) {
            registeredLocaleDicts.push({ ns, locale, dict });
            for (const val of Object.values(dict)) {
              expect(typeof val).toBe("string");
            }
            return () => {};
          },
          getLocale() {
            return { active: activeLocale, locales: ["en", "zh"], revision: 1 };
          },
          subscribe(listener: () => void) {
            localeSubscribers.add(listener);
            return () => localeSubscribers.delete(listener);
          },
        },
        remote: remoteObj,
        slots: {
          inject(slotName: string, factory: () => (() => void) | void) {
            const dispose = factory();
            return () => {
              dispose?.();
              activeSlots.delete(slotName);
            };
          },
          register(
            options: Record<string, unknown>,
            component: React.ComponentType<Record<string, unknown>>,
          ) {
            const name = String(options.name);
            activeSlots.set(name, { options, component });
            return () => {
              activeSlots.delete(name);
            };
          },
        },
        effect(setup: () => (() => void | Promise<void>) | void) {
          const cleanup = setup();
          if (typeof cleanup === "function") {
            effectCleanups.push(cleanup);
          }
        },
      });

      expect(remoteMounted).toBe(true);
      expect(remoteDisposed).toBe(false);
      expect(registeredLocaleDicts.map((d) => d.locale).sort()).toEqual(["en", "zh"]);
      expect(activeSlots.has("plugins.bundle.config")).toBe(true);
      expect(activeSlots.has("conversation.input.left")).toBe(false);
      expect(activeSlots.has("sidebar.right.pane.tab")).toBe(false);
      expect(activeSlots.has("plugins.item")).toBe(false);

      const { createRoot } = await import("react-dom/client");
      const SlotComponent = activeSlots.get("plugins.bundle.config")!.component;
      root = createRoot(container!);

      // 1. `view: "summary"` renders ONLY single-line description
      await act(async () => {
        root!.render(React.createElement(SlotComponent, { view: "summary" }));
      });
      expect(container!.querySelector('[data-testid="agent-remote-summary"]')?.textContent).toContain("分享本机");
      expect(container!.querySelector('[data-testid="agent-remote-settings"]')).toBeNull();

      // 2. `view: "page"` renders refactored progressive-disclosure layout
      await act(async () => {
        root!.render(React.createElement(SlotComponent, { view: "page" }));
      });

      const banner = container!.querySelector('[data-testid="optional-acp-adapter"]');
      expect(banner?.querySelector('[data-testid="acp-adapter-package"]')?.textContent).toBe("@zaimokuza/dsh-acp-adapter");
      expect(banner?.querySelector('[data-testid="acp-adapter-status"]')?.textContent).toBe("未安装");
      expect(banner?.textContent).not.toContain("dsh plugin add");
      expect(banner?.querySelector('[data-testid="install-acp-adapter-btn"]')).toBeNull();
      expect(banner?.querySelector('[data-testid="copy-acp-package"]')).toBeTruthy();
      expect(calls).not.toContain("installAcpAdapter");

      // Zero explanatory subtitle <p> elements inside settings cards
      expect(
        container!.querySelectorAll('[data-testid="agent-remote-settings"] section p').length,
      ).toBe(0);

      // Binary is ready with custom binaryPath -> no top alert bar, footer visible & collapsed by default
      expect(container!.querySelector('[data-testid="binary-progress-bar"]')).toBeNull();
      expect(container!.querySelector('[data-testid="binary-details"]')).toBeNull();
      expect(
        container!.querySelector('[data-testid="binary-status-summary"]')?.textContent,
      ).toContain("就绪");

      const footer = container!.querySelector('[data-testid="binary-footer-section"]')!;
      expect(footer.querySelector('[data-testid="binary-package"]')?.textContent).toBe("agent-remote");
      expect(footer.textContent).not.toContain("/opt/agent-remote");
      expect(footer.querySelector("input, button")).toBeNull();

      // Sharing and remote connections have separate, localized headings.
      const local = container!.querySelector('[data-testid="local-sharing-section"]')!;
      const remote = container!.querySelector('[data-testid="remote-servers-section"]')!;
      const settingsLink = local.querySelector<HTMLButtonElement>('[data-testid="open-remote-settings"]')!;
      settingsLink.click();
      expect(openedBundles).toEqual(["ds-harness-remote"]);
      expect(local.querySelector(".ar-inline-editor")).toBeNull();
      expect(local.querySelector("h2")?.textContent).toBe("本地共享");
      expect(remote.querySelector("h2")?.textContent).toBe("远程接入");
      expect(local.querySelector('[data-testid="add-remote-server-btn"]')).toBeNull();
      expect(remote.querySelector('[data-testid="add-remote-server-btn"]')?.textContent).toBe("添加连接");
      expect(local.querySelector('[data-tone="info"]')).toBeNull();
      const paired = remote.querySelector('[data-testid="remote-card-paired"]')!;
      expect(paired.textContent).toContain("haru-local");
      expect(paired.textContent).toContain("DS Harness Remote");
      expect(paired.textContent).not.toContain("01a0ab0e-974b-7001-b970-1d2c511e8ea2");

      await act(async () => {
        activeLocale = "en";
        for (const fn of localeSubscribers) fn();
      });
      expect(local.querySelector("h2")?.textContent).toBe("Share Local Agents");
      expect(remote.querySelector("h2")?.textContent).toBe("Remote Agents");

      expect(container!.querySelector('[data-testid="local-gateway-card"]')).toBeNull();
      expect(container!.querySelector('[data-testid="local-runtime-card"]')).toBeNull();
      expect(container!.querySelector('[data-testid="local-expose-runtime-section"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="local-scan-agents-btn"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="local-expose-switch"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-servers-empty"]')).toBeNull();

      const serversSection = container!.querySelector(
        '[data-testid="remote-servers-section"]',
      ) as HTMLElement;
      const localRow = container!.querySelector(
        '[data-testid="local-server-row"]',
      ) as HTMLElement;
      const remoteRow = container!.querySelector(
        '[data-testid="remote-card-gpu-1"]',
      ) as HTMLElement;
      expect(localRow.parentElement?.classList.contains("ar-settings-list")).toBe(true);
      expect(remoteRow.parentElement?.classList.contains("ar-settings-list")).toBe(true);
      expect(serversSection.contains(banner)).toBe(false);
      const components = container!.querySelector('[data-testid="components-section"]')!;
      expect(components.querySelector("h2")?.textContent).toBe("Components");
      expect(components.querySelector('[data-testid="acp-adapter-status"]')?.textContent).toBe("Not installed");
      const rows = components.querySelectorAll(".ar-component-row");
      expect(rows).toHaveLength(3);
      expect(components.querySelector('[data-testid="dsh-remote-package"]')?.textContent).toBe("ds-harness-remote");
      expect(components.querySelector('[data-testid="dsh-remote-status"]')?.textContent).toBe("Installed");
      expect(components.querySelector('[data-testid="copy-dsh-remote-package"]')).toBeTruthy();
      for (const row of rows) {
        expect(row.querySelector("h3 + .ar-component-package + .ar-component-status")).toBeTruthy();
      }
      expect(components.contains(banner)).toBe(true);
      expect(components.querySelector('[data-testid="binary-footer-section"]')).toBeTruthy();
      const features = container!.querySelector('[data-testid="local-features-section"]')!;
      expect(features.querySelector("h2")?.textContent).toBe("Local Features");
      expect(features.querySelector('.ar-feature-header > h3 + [data-testid="local-scan-agents-btn"]')).toBeTruthy();
      expect(features.querySelector('[data-testid="local-expose-switch"]')).toBeNull();
      expect(features.querySelector('[data-testid="sandbox-feature-switch"]')).toBeNull();
      expect(features.querySelector('[data-testid="local-agent-badges"]')).toBeNull();
      expect(features.querySelector('[data-testid="local-refresh-agents-btn"]')).toBeNull();
      expect(local.hasAttribute("open")).toBe(true);
      expect(remote.hasAttribute("open")).toBe(true);
      expect(features.hasAttribute("open")).toBe(false);
      expect(components.hasAttribute("open")).toBe(false);
      expect(local.contains(localRow)).toBe(true);
      expect(remote.contains(remoteRow)).toBe(true);
      expect(
        Boolean(localRow.compareDocumentPosition(remoteRow) & 4),
      ).toBe(true);

      // Both transports stay visible without the hostname or local agent list.
      expect(localRow.querySelector('[data-testid="local-host-name"]')).toBeNull();
      expect(localRow.querySelector('[data-testid="local-agent-badges"]')).toBeNull();
      expect(localRow.querySelectorAll('button[role="switch"]')).toHaveLength(2);
      expect(container!.querySelector('[data-testid="local-address-summary"]')).toBeNull();
      expect(container!.querySelector('[data-testid="copy-share-link-btn"]')).toBeNull();
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();

      // First-time toggle ON (!configured && !enabled) -> opens LocalServerEditor in "first-enable" mode
      // instead of starting immediately, preselects Tailscale (1st), auto-scans ports, and Escape keeps switch OFF
      const localSwitch = container!.querySelector(
        '[data-testid="local-enabled-switch"] button[role="switch"]',
      ) as HTMLButtonElement;
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");

      await act(async () => {
        localSwitch.click();
      });
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");
      const firstEnableModal = container!.querySelector(
        '[data-testid="local-server-modal"]',
      ) as HTMLElement;
      expect(firstEnableModal.closest(".ar-inline-editor")).toBeTruthy();
      expect(local.querySelector('[role="dialog"]')).toBeNull();
      expect(firstEnableModal.getAttribute("data-mode")).toBe("first-enable");

      // Verify strict dropdown order & semantic labels: Tailscale first, localhost last before Custom IP
      const firstIpSelect = container!.querySelector(
        '[data-testid="local-ip-select"]',
      ) as HTMLSelectElement;
      expect(firstIpSelect.value).toBe("100.100.10.20");
      const optionLabels = [...firstIpSelect.options].map((o) => o.textContent);
      expect(optionLabels).toEqual([
        "Tailscale · 100.100.10.20 (my-box.ts.net)",
        "LAN · 192.168.1.88",
        "All Interfaces · 0.0.0.0",
        "Localhost · 127.0.0.1",
        "Custom IP...",
      ]);

      expect(container!.querySelector("#ar-local-transport-dsh-remote-p2p")).toBeNull();
      const remoteSwitch = local.querySelector<HTMLButtonElement>(
        '[data-testid="local-remote-enabled-switch"] button[role="switch"]',
      )!;
      expect(remoteSwitch.getAttribute("aria-checked")).toBe("false");

      // Auto-assigned free ports (2222 -> 2223) with subtle hint
      expect(calls).toContain(
        'suggestLocalPorts:{"baseIp":"100.100.10.20","preferredSshPort":2222,"preferredWebPort":3000}',
      );
      expect(
        (
          container!.querySelector(
            '[data-testid="local-ssh-port-input"]',
          ) as HTMLInputElement
        ).value,
      ).toBe("2223");
      expect(
        container!.querySelector('[data-testid="local-ports-auto-hint"]'),
      ).toBeTruthy();

      // Inline validation: equal ports and < 1024 disable submit button
      const firstWebInput = container!.querySelector(
        '[data-testid="local-web-port-input"]',
      ) as HTMLInputElement;
      const firstSubmitBtn = container!.querySelector(
        '[data-testid="local-apply-ports-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        setInputValue(firstWebInput, "2223");
      });
      expect(firstSubmitBtn.disabled).toBe(true);
      expect(
        container!.querySelector('[data-testid="local-modal-validation-error"]'),
      ).toBeTruthy();

      await act(async () => {
        setInputValue(firstWebInput, "80");
      });
      expect(firstSubmitBtn.disabled).toBe(true);

      // Click one-click auto-assign button -> restores valid ports
      const autoPortsBtn = container!.querySelector(
        '[data-testid="local-auto-ports-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        autoPortsBtn.click();
      });
      expect(firstSubmitBtn.disabled).toBe(false);
      expect(
        container!.querySelector('[data-testid="local-modal-validation-error"]'),
      ).toBeNull();

      // Cancel keeps switch OFF and configured=false
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="local-modal-cancel"]',
          ) as HTMLButtonElement
        ).click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");

      // Re-click switch -> opens first-enable modal again; confirm Enable submits configured: true, enabled: true
      await act(async () => {
        localSwitch.click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeTruthy();
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="local-apply-ports-btn"]',
          ) as HTMLButtonElement
        ).click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      expect(calls).toContain(
        'updateLocalServer:{"configured":true,"enabled":true,"baseIp":"100.100.10.20","sshPort":2223,"webPort":3000}',
      );
      expect(localSwitch.getAttribute("aria-checked")).toBe("true");
      expect(
        container!.querySelector('[data-testid="local-address-summary"]')?.textContent,
      ).toBe("100.100.10.20:2223");

      // Once configured=true, toggling switch OFF and back ON works directly without modal!
      await act(async () => {
        localSwitch.click();
      });
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      await act(async () => {
        localSwitch.click();
      });
      expect(localSwitch.getAttribute("aria-checked")).toBe("true");
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();

      // Admin share link button is intentionally removed from local-server-row;
      // sharing is done via personal shared member rows instead
      expect(container!.querySelector('[data-testid="copy-share-link-btn"]')).toBeNull();
      expect(local.querySelector('[data-testid="shared-members-section"]')).toBeTruthy();

      await act(async () => {
        local.querySelector<HTMLButtonElement>('[data-testid="add-shared-member-btn"]')!.click();
      });
      const memberFields = local.querySelector(".ar-member-fields")!;
      expect(memberFields.querySelector("#ar-member-username")).toBeTruthy();
      const permission = memberFields.querySelector<HTMLElement>('[data-testid="member-agent-toggle-claude"]')!;
      expect(permission.closest(".ar-inline-editor")).toBeTruthy();
      expect(local.querySelector('[role="dialog"]')).toBeNull();
      expect(permission.querySelector(".ar-model-status")?.textContent).toBe("All");
      await act(async () => permission.querySelector<HTMLButtonElement>(".ar-model-trigger")!.click());
      expect(calls).toContain("listLocalAgentModels:claude");
      expect(memberFields.querySelector(".ar-model-toolbar > span")?.textContent).toBe("All models enabled");
      const permissionSwitch = permission.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(permissionSwitch.getAttribute("aria-checked")).toBe("true");
      await act(async () => { permissionSwitch.click(); });
      expect(permissionSwitch.getAttribute("aria-checked")).toBe("false");
      await act(async () => {
        local.querySelector<HTMLButtonElement>('[data-testid="member-modal-cancel"]')!.click();
      });

      const deviceRow = local.querySelector('[data-testid="shared-member-row-dsh-test-device"]')!;
      expect(local.querySelectorAll(".ar-access-list > .ar-access-row")).toHaveLength(2);
      expect(local.querySelector(".ar-access-row .ar-transport-tag")?.textContent).toBe("Direct IP");
      expect(deviceRow.querySelector('.ar-access-actions [data-testid="member-edit-dsh-test-device"]')).toBeTruthy();
      expect(deviceRow.querySelector(".ar-access-name + .ar-access-toggle [role=switch]")).toBeTruthy();
      expect(deviceRow.querySelector(".ar-access-actions [role=switch]")).toBeNull();
      expect(deviceRow.querySelector("strong")?.textContent).toBe("Office Mac");
      expect(deviceRow.querySelector("strong")?.title).toBe("DSH abcdef123456");
      expect(deviceRow.querySelector(".ar-access-name .ar-agent-tags")?.textContent).toContain("Claude Code");
      expect(deviceRow.textContent).not.toContain("macOS");
      expect(deviceRow.textContent).toContain("DS Harness Remote");
      await act(async () => {
        deviceRow.querySelector<HTMLButtonElement>('[data-testid="member-edit-dsh-test-device"]')!.click();
      });
      const modalTitle = local.textContent ?? "";
      expect(modalTitle).toContain("Office Mac");
      expect(modalTitle).toContain("DSH abcdef123456");
      await act(async () => {
        local.querySelector<HTMLButtonElement>('[data-testid="member-modal-cancel"]')!.click();
      });

      const copyMemberBtn = container!.querySelector(
        '[data-testid="member-copy-uri-mem-alice"]',
      ) as HTMLButtonElement;
      expect(copyMemberBtn).toBeTruthy();
      await act(async () => {
        copyMemberBtn.click();
      });
      expect(copiedClipboard.at(-1)).toBe(
        "agent-remote://alice:aliceSecretToken24Chars1@100.100.10.20:2223?fp=SHA256%3Alocalgatewayfp",
      );

      // Click Settings button on local row -> expands the SSH editor in "edit" mode
      const localSettingsBtn = container!.querySelector(
        '[data-testid="local-settings-btn"]',
      ) as HTMLButtonElement;
      expect(localSettingsBtn).toBeTruthy();
      await act(async () => {
        localSettingsBtn.click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeTruthy();
      await act(async () => { remoteSwitch.click(); });
      expect(remoteSwitch.getAttribute("aria-checked")).toBe("true");
      expect(localSwitch.getAttribute("aria-checked")).toBe("true");
      expect(calls).toContain('updateLocalServer:{"remoteEnabled":true}');
      const sshRow = local.querySelector('[data-testid="local-ssh-row"]')!;
      const localRemoteRow = local.querySelector<HTMLElement>('[data-testid="local-remote-row"]')!;
      expect(sshRow.nextElementSibling?.querySelector('[data-testid="local-server-modal"]')).toBeTruthy();
      expect(sshRow.nextElementSibling?.nextElementSibling).toBe(localRemoteRow);
      // External dashboard link and initialAdminPassword are removed to forbid sharing admin
      expect(container!.querySelector('[data-testid="local-web-url"]')).toBeNull();
      expect(
        container!.querySelector('[data-testid="local-initial-password-box"]'),
      ).toBeNull();

      expect(sshRow.nextElementSibling?.querySelector("h3")).toBeNull();
      expect(local.querySelector('[data-testid="local-refresh-agents-btn"]')).toBeNull();

      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="local-remote-settings-btn"]')!.click();
      });
      expect(container!.querySelector('[data-testid="local-ip-select"]')).toBeNull();
      expect(sshRow.nextElementSibling).toBe(localRemoteRow);
      expect(localRemoteRow.nextElementSibling?.querySelector("h3")).toBeNull();
      expect(localRemoteRow.nextElementSibling?.querySelector('[data-testid="dsh-remote-host-bar"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="copy-p2p-share-link-btn"]')).toBeNull();
      expect(container!.querySelector('[data-testid="stream-host-instructions"]')).toBeTruthy();
      expect(localRemoteRow.querySelector('[data-testid="open-remote-settings"]')).toBeTruthy();
      expect(localRemoteRow.querySelector('[data-testid="create-invite"]')).toBeNull();

      await act(async () => local.querySelector<HTMLButtonElement>('[data-testid="add-shared-member-btn"]')!.click());
      const memberDirectTab = local.querySelector<HTMLButtonElement>("#ar-member-transport-direct")!;
      const remoteTab = local.querySelector<HTMLButtonElement>("#ar-member-transport-dsh-remote-p2p")!;
      expect(memberDirectTab.getAttribute("aria-selected")).toBe("true");
      await act(async () => remoteTab.click());
      expect(remoteTab.getAttribute("aria-selected")).toBe("true");
      const createInvite = local.querySelector<HTMLButtonElement>('[data-testid="member-create-invite"]')!;
      expect(createInvite.previousElementSibling?.getAttribute("data-testid")).toBe("member-modal-cancel");
      await act(async () => createInvite.click());
      expect(local.querySelector('[data-testid="member-modal-save"]')).toBeNull();
      expect(local.querySelector("#ar-member-username")).toBeNull();
      const beforeCopy = copiedClipboard.length;
      await act(async () => local.querySelector<HTMLButtonElement>('[data-testid="member-copy-invite"]')!.click());
      expect(copiedClipboard.slice(beforeCopy)).toEqual(["agent-share:v1:invite-test"]);
      expect(memberDirectTab.disabled).toBe(true);
      await act(async () => local.querySelector<HTMLButtonElement>('[data-testid="member-modal-cancel"]')!.click());
      expect(container!.querySelector('[data-testid="dsh-remote-allow-port-btn"]')).toBeNull();

      await act(async () => {
        localSettingsBtn.click();
      });
      const ipSelect = container!.querySelector(
        '[data-testid="local-ip-select"]',
      ) as HTMLSelectElement;
      expect(ipSelect).toBeTruthy();
      expect(ipSelect.textContent).toContain("100.100.10.20");
      expect(ipSelect.textContent).toContain("192.168.1.88");

      const webPortInput = container!.querySelector(
        '[data-testid="local-web-port-input"]',
      ) as HTMLInputElement;
      await act(async () => {
        setInputValue(webPortInput, "3100");
      });
      const applyPortsBtn = container!.querySelector(
        '[data-testid="local-apply-ports-btn"]',
      ) as HTMLButtonElement;
      expect(applyPortsBtn).toBeTruthy();
      await act(async () => {
        applyPortsBtn.click();
      });
      expect(calls).toContain(
        'updateLocalServer:{"configured":true,"baseIp":"100.100.10.20","sshPort":2223,"webPort":3100}',
      );
      // Saving closes local settings modal
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();

      // Re-open local settings modal, modify draft, cancel -> does not pollute next open
      await act(async () => {
        localSettingsBtn.click();
      });
      const sshPortInput = container!.querySelector(
        '[data-testid="local-ssh-port-input"]',
      ) as HTMLInputElement;
      expect(sshPortInput.value).toBe("2223");
      await act(async () => {
        setInputValue(sshPortInput, "2299");
      });
      const localCancelBtn = container!.querySelector(
        '[data-testid="local-modal-cancel"]',
      ) as HTMLButtonElement;
      await act(async () => {
        localCancelBtn.click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      await act(async () => {
        localSettingsBtn.click();
      });
      expect(
        (
          container!.querySelector(
            '[data-testid="local-ssh-port-input"]',
          ) as HTMLInputElement
        ).value,
      ).toBe("2223");
      await act(async () => {
        domWindow!.dispatchEvent(
          new domWindow!.KeyboardEvent("keydown", { key: "Escape" }),
        );
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();

      // Switch bind IP to 0.0.0.0 -> share-target-select appears in modal and drives main-row copy-share-link-btn
      await act(async () => {
        localSettingsBtn.click();
      });
      const ipSelectForAny = container!.querySelector(
        '[data-testid="local-ip-select"]',
      ) as HTMLSelectElement;
      await act(async () => {
        ipSelectForAny.value = "0.0.0.0";
        ipSelectForAny.dispatchEvent(
          new domWindow!.Event("change", { bubbles: true }) as unknown as Event,
        );
      });
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="local-apply-ports-btn"]',
          ) as HTMLButtonElement
        ).click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      await act(async () => {
        localSettingsBtn.click();
      });
      const shareTargetSelect = container!.querySelector(
        '[data-testid="share-target-select"]',
      ) as HTMLSelectElement;
      expect(shareTargetSelect).toBeTruthy();
      expect(shareTargetSelect.textContent).not.toContain("this-host");
      expect(shareTargetSelect.textContent).not.toContain("dev-p2p-1");
      await act(async () => {
        shareTargetSelect.value = "192.168.1.88";
        shareTargetSelect.dispatchEvent(
          new domWindow!.Event("change", { bubbles: true }) as unknown as Event,
        );
      });
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="local-modal-cancel"]',
          ) as HTMLButtonElement
        ).click();
      });
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="member-copy-uri-mem-alice"]',
          ) as HTMLButtonElement
        ).click();
      });
      expect(copiedClipboard.at(-1)).toBe(
        "agent-remote://alice:aliceSecretToken24Chars1@192.168.1.88:2223?fp=SHA256%3Alocalgatewayfp",
      );

      // 5. Fingerprint mismatch prompt & explicit Trust New Fingerprint
      expect(container!.querySelector('[data-testid="remote-mismatch-gpu-1"]')).toBeTruthy();
      const trustBtn = container!.querySelector(
        '[data-testid="remote-trust-btn-gpu-1"]',
      ) as HTMLButtonElement;
      await act(async () => {
        trustBtn.click();
      });
      expect(calls).toContain("probeRemoteServer:gpu-1:true");
      expect(container!.querySelector('[data-testid="remote-mismatch-gpu-1"]')).toBeNull();

      const editPaired = paired.querySelector<HTMLButtonElement>('[data-testid="remote-edit-paired"]')!;
      await act(async () => { editPaired.click(); });
      expect(paired.querySelector('[data-testid="remote-transport-section"]')).toBeNull();
      expect(paired.querySelector('[data-testid="remote-select-dsh-device"]')).toBeTruthy();
      const fields = paired.querySelector(".ar-host-alias")!;
      expect(fields.querySelector("#ar-remote-dsh-device")).toBeTruthy();
      expect(fields.querySelector("#ar-remote-name")).toBeTruthy();
      for (const id of ["local-sharing", "remote-servers", "local-features", "components"]) {
        expect(container!.querySelector(`details[data-testid="${id}-section"] > summary`)).toBeTruthy();
      }
      expect(paired.querySelector('[data-testid="remote-paste-uri-btn"]')).toBeNull();
      expect(paired.querySelector('[data-testid="remote-p2p-paste-input"]')).toBeNull();
      expect(paired.querySelector('[data-testid="remote-refresh-devices-btn"]')).toBeTruthy();
      expect(paired.querySelector('[data-testid="remote-input-host"]')).toBeNull();
      expect(paired.querySelector('[data-testid="remote-select-dsh-device"]')).toBeTruthy();
      expect(paired.querySelector('details [data-testid="remote-preset-fingerprint"]')?.textContent).toBe("SHA256:paired");
      await act(async () => { editPaired.click(); });

      const originalProbe = namespace.probeRemoteServer;
      const pairedProbe = paired.querySelector<HTMLButtonElement>('[data-testid="remote-probe-paired"]')!;
      namespace.probeRemoteServer = async () => { throw new Error("Connection closed"); };
      await act(async () => { pairedProbe.click(); });
      expect(paired.textContent).toContain("Connection closed");
      expect(paired.textContent).toContain("dsh-agent-share is installed and enabled");
      expect(paired.textContent).toContain("sshDevice");
      namespace.probeRemoteServer = async () => { throw new Error("Local agent-remote device authentication check failed"); };
      await act(async () => { pairedProbe.click(); });
      expect(paired.textContent).toContain("Recheck or update agent-remote");
      expect(paired.textContent).not.toContain("sshDevice");
      namespace.probeRemoteServer = originalProbe;
      await act(async () => { pairedProbe.click(); });
      expect(paired.textContent).not.toContain("Recheck or update agent-remote");

      // Finish a toggle before an older probe to exercise out-of-order responses.
      const probeGate = Promise.withResolvers<void>();
      const toggleGate = Promise.withResolvers<void>();
      const probe = namespace.probeRemoteServer;
      const toggle = namespace.toggleRemoteServer;
      namespace.probeRemoteServer = async (...args) => {
        const result = await probe(...args);
        await probeGate.promise;
        return result;
      };
      namespace.toggleRemoteServer = async (...args) => {
        const result = await toggle(...args);
        await toggleGate.promise;
        return result;
      };
      const probeBtn = remote.querySelector<HTMLButtonElement>('[data-testid="remote-probe-gpu-1"]')!;
      const pairedSwitch = paired.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(paired.querySelector(".ar-access-name + .ar-access-toggle [role=switch]")).toBe(pairedSwitch);
      expect(paired.querySelector(".ar-access-actions [role=switch]")).toBeNull();
      const probeLabel = probeBtn.textContent;
      await act(async () => { probeBtn.click(); });
      expect(probeBtn.textContent).toBe(probeLabel);
      expect(probeBtn.getAttribute("aria-label")).toBe("Probing...");
      expect(probeBtn.disabled).toBe(true);
      expect(remote.querySelector('.ar-agent-tags [data-tone="neutral"]')).toBeTruthy();
      expect(paired.querySelector('.ar-access-name strong + .ar-transport-tag [data-tone="info"]')).toBeTruthy();
      expect(paired.querySelector('.ar-access-name > [data-dsh-primitive="StateDot"]')).toBeTruthy();
      expect(remoteRow.querySelector(".ar-access-name .ar-agent-tags")?.textContent).toContain("Claude Code");
      expect(remoteRow.querySelector(".ar-access-name strong + .ar-transport-tag")?.textContent).toBe("Direct IP");
      expect(remoteRow.querySelector(".ar-access-actions")?.contains(probeBtn)).toBe(true);
      expect(pairedSwitch.disabled).toBe(false);
      expect(localSettingsBtn.disabled).toBe(false);
      await act(async () => { pairedSwitch.click(); });
      expect(pairedSwitch.disabled).toBe(true);
      expect(localSwitch.disabled).toBe(false);
      await act(async () => { toggleGate.resolve(); });
      expect(pairedSwitch.disabled).toBe(false);
      expect(probeBtn.disabled).toBe(true);
      await act(async () => { probeGate.resolve(); });
      expect(probeBtn.disabled).toBe(false);
      expect(pairedSwitch.getAttribute("aria-checked")).toBe("false");

      // 7. Add Remote Server inline editor: name/tools/placement collapsed, auth mode toggled inline, P2P SegmentedControl & Escape close
      const addBtn = container!.querySelector(
        '[data-testid="add-remote-server-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        addBtn.click();
      });
      expect(container!.querySelector('[data-dsh-primitive="Modal"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-server-modal"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="remote-advanced-panel"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-input-name"]')).toBeTruthy();
      expect(container!.querySelector("#ar-remote-auth-password")).toBeNull();

      expect(container!.querySelector<HTMLButtonElement>('[data-testid="remote-modal-save"]')!.disabled).toBe(true);
      const sshFields = container!.querySelectorAll(".ar-host-alias > div input");
      expect(Array.from(sshFields, input => input.id)).toEqual([
        "ar-remote-host", "ar-remote-name", "ar-remote-user", "ar-remote-password",
      ]);
      // Inline auth mode toggle switches between password and SSH key in-place
      expect(container!.querySelector('[data-testid="remote-input-password"]')).toBeTruthy();
      const authToggleBtn = container!.querySelector(
        '[data-testid="remote-auth-mode-toggle"]',
      ) as HTMLButtonElement;
      await act(async () => {
        authToggleBtn.click();
      });
      expect(Array.from(container!.querySelectorAll(".ar-host-alias > div input"), input => input.id)).toEqual([
        "ar-remote-host", "ar-remote-name", "ar-remote-user", "ar-remote-identity",
      ]);
      expect(container!.querySelector('[data-testid="remote-input-password"]')).toBeNull();
      await act(async () => {
        authToggleBtn.click();
      });
      expect(container!.querySelector('[data-testid="remote-input-password"]')).toBeTruthy();

      // Stage 18: remote modal removes tools/placement/advanced toggle and shows optional Name directly
      expect(container!.querySelector('[data-testid="remote-advanced-toggle"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-advanced-panel"]')).toBeNull();
      expect(container!.querySelector("#ar-remote-tools")).toBeNull();
      expect(container!.querySelector("#ar-remote-placement")).toBeNull();
      expect(container!.querySelector('[data-testid="remote-input-name"]')).toBeTruthy();

      // Switch to P2P transport via SegmentedControl
      const p2pTab = container!.querySelector(
        "#ar-remote-transport-dsh-remote-p2p",
      ) as HTMLButtonElement;
      await act(async () => {
        p2pTab.click();
      });
      expect(calls).toContain("listDshRemoteDevices");
      const deviceSelect = container!.querySelector(
        '[data-testid="remote-select-dsh-device"]',
      ) as HTMLSelectElement;
      expect(container!.querySelector("#ar-remote-transport-dsh-remote-p2p")?.textContent).toContain("DS Harness Remote");
      expect(deviceSelect.closest(".ar-host-alias")?.querySelector("#ar-remote-name")).toBeTruthy();
      expect(deviceSelect.value).toBe("dev-p2p-1");
      expect(container!.querySelector('[data-testid="remote-device-id"]')?.textContent).toBe("dev-p2p-1");

      expect(container!.querySelector('[data-testid="remote-input-dsh-web-port"]')).toBeNull();
      const remoteHelp = container!.querySelector('[data-testid="stream-auth-help"]')?.textContent;
      expect(remoteHelp).toContain("Share Local Agents");
      expect(remoteHelp).toContain("Third-party plugin access");
      expect(remoteHelp).toContain("dsh-agent-share");
      expect(remoteHelp).toContain("sshDevice");

      const clickAction = async (id: string) => {
        await act(async () => container!.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
      };
      expect(container!.querySelector("#ar-friend-code")).toBeNull();
      expect(container!.querySelector('[data-testid="remote-paste-uri-btn"]')).toBeNull();
      clipboardReadValue = "  invite-test  ";
      await clickAction("use-invite");
      expect(container!.querySelector<HTMLInputElement>("#ar-friend-code")!.value).toBe("invite-test");
      expect(container!.querySelector("#ar-remote-dsh-device")).toBeNull();
      expect(container!.querySelector("#ar-remote-name")).toBeNull();
      expect(container!.querySelector('[data-testid="remote-modal-save"]')).toBeNull();
      await clickAction("choose-device");
      expect(container!.querySelector<HTMLSelectElement>("#ar-remote-dsh-device")!.value).toBe("dev-p2p-1");
      clipboardReadValue = null;
      await clickAction("use-invite");
      const code = container!.querySelector<HTMLInputElement>('[data-testid="invite-code"]')!;
      const accept = container!.querySelector<HTMLButtonElement>('[data-testid="accept-invite"]')!;
      expect(code.value).toBe("invite-test");
      await act(async () => setInputValue(code, "bad"));
      await act(async () => accept.click());
      expect(container!.querySelector("#ar-friend-code")).toBe(code);
      expect(container!.textContent).toContain("This code expired");
      expect(container!.textContent).not.toContain("Member access claimed");
      await act(async () => setInputValue(code, "  invite-test  "));
      await act(async () => accept.click());
      expect(container!.querySelector("#ar-friend-code")).toBeNull();
      const acceptedDevice = container!.querySelector<HTMLSelectElement>("#ar-remote-dsh-device")!;
      expect(acceptedDevice.value).toBe("friend");
      expect(container!.querySelector('[data-testid="remote-preset-fingerprint"]')?.textContent).toContain("SHA256:verified");
      expect(Array.from(acceptedDevice.querySelectorAll("optgroup"), group => group.label))
        .toEqual(["My devices", "Shared with me"]);

      const directTab = container!.querySelector(
        "#ar-remote-transport-direct",
      ) as HTMLButtonElement;
      await act(async () => {
        directTab.click();
      });
      const hostInput = container!.querySelector(
        '[data-testid="remote-input-host"]',
      ) as HTMLInputElement;
      expect(hostInput).toBeTruthy();

      // Paste agent-remote:// URI auto-fills host, username, name, and preset fingerprint
      clipboardReadValue =
        "agent-remote://alice@100.100.10.20:2222?fp=SHA256:pastedfp&name=Tailscale+GPU";
      const pasteBtn = container!.querySelector(
        '[data-testid="remote-paste-uri-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        pasteBtn.click();
      });
      expect(hostInput.value).toBe("100.100.10.20:2222");
      const userInput = container!.querySelector(
        '[data-testid="remote-input-username"]',
      ) as HTMLInputElement;
      expect(userInput.value).toBe("alice");
      expect(
        container!.querySelector('[data-testid="remote-preset-fingerprint"]')?.textContent,
      ).toContain("SHA256:pastedfp");

      await act(async () => {
        domWindow!.dispatchEvent(
          new domWindow!.KeyboardEvent("keydown", { key: "Escape" }),
        );
      });
      expect(container!.querySelector('[data-testid="remote-server-modal"]')).toBeNull();

      // 8. Delete remote card
      const deleteBtn = container!.querySelector(
        '[data-testid="remote-delete-gpu-1"]',
      ) as HTMLButtonElement;
      await act(async () => {
        deleteBtn.click();
      });
      expect(calls).toContain("deleteRemoteServer:gpu-1");
      expect(container!.querySelector('[data-testid="remote-card-gpu-1"]')).toBeNull();

      // SSH can stop while Remote stays on.
      await act(async () => { localSwitch.click(); });
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");
      expect(remoteSwitch.getAttribute("aria-checked")).toBe("true");
      expect(local.querySelector('[data-testid="local-address-summary"]')).toBeNull();
      await act(async () => { local.querySelector<HTMLButtonElement>('[data-testid="local-remote-settings-btn"]')!.click(); });
      expect(local.querySelector('[data-testid="dsh-remote-host-bar"]')).toBeTruthy();
      expect(local.querySelector("#ar-local-ssh-port")).toBeNull();
      expect(local.querySelector('[data-testid="copy-p2p-share-link-btn"]')).toBeNull();

      expect(local.querySelector('[data-testid^="member-copy-uri-"]')).toBeNull();

      // Both layouts use the same settings and editors. Keep drafts safe while editing.
      const layoutTab = (value: string) => container!.querySelector<HTMLButtonElement>(`#ar-layout-${value}`)!;
      expect(layoutTab("tabs").disabled).toBe(true);
      await clickAction("local-remote-settings-btn");
      expect(layoutTab("inline").getAttribute("aria-selected")).toBe("true");
      await act(async () => layoutTab("tabs").click());
      expect(container!.querySelector('[data-testid="settings-layout"] [data-testid="settings-tabs"]')).toBeNull();
      expect(container!.querySelector("#ar-tab-sharing")?.getAttribute("aria-selected")).toBe("true");
      expect(container!.querySelector(".ar-settings-group > summary")).toBeNull();
      await clickAction("add-shared-member-btn");
      expect(container!.querySelector('[role="dialog"] [data-testid="member-create-invite"]')).toBeTruthy();
      expect(container!.querySelector("#ar-member-username")).toBeNull();
      await clickAction("member-modal-cancel");
      await act(async () => container!.querySelector<HTMLButtonElement>('[data-testid="local-enabled-switch"] button')!.click());
      await clickAction("add-shared-member-btn");
      expect(container!.querySelector('[role="dialog"] #ar-member-transport-dsh-remote-p2p')).toBeTruthy();
      await act(async () => setInputValue(container!.querySelector<HTMLInputElement>("#ar-member-username")!, "alice"));
      await clickAction("member-modal-save");
      expect(container!.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("Duplicate member");
      await clickAction("member-modal-cancel");
      await act(async () => container!.querySelector<HTMLButtonElement>("#ar-tab-remote")!.click());
      expect(container!.querySelectorAll(".ar-tab-panels > [role=tabpanel]")).toHaveLength(3);
      expect(container!.querySelectorAll('.ar-tab-panel[aria-hidden="true"]')).toHaveLength(2);
      expect(container!.querySelector("#ar-tab-remote-panel")?.getAttribute("aria-hidden")).toBe("false");
      await clickAction("add-remote-server-btn");
      expect(container!.querySelector('[role="dialog"] #ar-remote-transport-dsh-remote-p2p')).toBeTruthy();
      await clickAction("remote-modal-cancel");
      await act(async () => container!.querySelector<HTMLButtonElement>("#ar-tab-general")!.click());
      expect(container!.querySelector('[data-testid="sandbox-feature-switch"]')).toBeNull();
      expect(container!.querySelector('[data-testid="local-scan-agents-btn"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="copy-acp-package"]')).toBeTruthy();
      await act(async () => root!.render(null));
      await act(async () => root!.render(React.createElement(SlotComponent, { view: "page" })));
      expect(layoutTab("tabs").getAttribute("aria-selected")).toBe("true");
      await act(async () => layoutTab("inline").click());
      expect(container!.querySelector('[data-testid="settings-tabs"]')).toBeNull();
      expect(container!.querySelectorAll("details.ar-settings-group > summary").length).toBeGreaterThanOrEqual(4);

      // 9. Unload disposes slots + Typert remote
      await applyCleanup();
      expect(activeSlots.size).toBe(0);
      expect(remoteDisposed).toBe(true);

      // Zero act(...) warnings!
      const actWarnings = consoleErrors.filter((msg) => msg.includes("act("));
      expect(actWarnings).toEqual([]);
    } finally {
      console.error = origError;
    }
  });

  it("hides P2P transport when unavailable, and filters dsh from local ACP entries", async () => {
    const { AgentRemoteSettingsPage } = await import(
      "../src/client/settings-page.tsx"
    );
    const { buildManagedAcpEntries } = await import("../src/host/acp-sync.ts");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");

    const entries = buildManagedAcpEntries({
      binaryPath: "/opt/agent-remote",
      localConfig: { ...DEFAULT_LOCAL_SERVER_CONFIG, exposeLocalRuntime: true },
      localState: {
        status: "stopped",
        pid: null,
        webUrl: null,
        sshAddress: null,
        sshFingerprint: null,
        initialAdminPassword: null,
        error: null,
        agents: [
          {
            id: "dsh",
            name: "DSH",
            via: "executable",
            version: "0.3.0",
          },
          {
            id: "claude",
            name: "Claude Code",
            via: "executable",
            version: "2.0.0",
          },
        ],
      },
      localDataDir: "/tmp/ar-data",
      remoteCards: [],
      getCardClientConfigPath: (id) => `/tmp/${id}.json`,
    });
    expect(Object.keys(entries)).toEqual(["ar-local-claude"]);

    const mockApi: AgentRemoteRpcApi = {
      ...optionalRpcStubs,
      async getState() {
        return {
          hostname: "dev-mac.local",
          settings: {
            localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG, enabled: false, exposeLocalRuntime: false },
            remoteServers: [],
          },
          binary: {
            state: "ready",
            binaryPath: "/cache/agent-remote",
            version: "0.1.0",
            source: "cache",
            downloadedBytes: 100,
            totalBytes: 100,
            percent: 100,
            error: null,
          },
          localServer: {
            status: "stopped",
            pid: null,
            webUrl: null,
            sshAddress: null,
            sshFingerprint: null,
            initialAdminPassword: null,
            error: null,
            agents: [],
          },
          acpAdapterInstalled: true,
          acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
          syncedEntryIds: [],
          dshRemoteHost: { installed: false, registered: false },
          dshRemoteClient: { available: false },
          networkInterfaces: [
            {
              address: "127.0.0.1",
              label: "Localhost · 127.0.0.1",
              interfaceName: "lo",
              kind: "loopback",
            },
            {
              address: "0.0.0.0",
              label: "All Interfaces · 0.0.0.0",
              interfaceName: "any",
              kind: "any",
            },
            {
              address: "203.0.113.9",
              label: "Public · 203.0.113.9",
              interfaceName: "eth1",
              kind: "wan",
            },
            {
              address: "192.168.1.10",
              label: "LAN · 192.168.1.10",
              interfaceName: "eth0",
              kind: "lan",
            },
            {
              address: "10.0.0.5",
              label: "LAN · 10.0.0.5",
              interfaceName: "wlan0",
              kind: "lan",
            },
            {
              address: "100.64.1.2",
              label: "Tailscale · 100.64.1.2",
              interfaceName: "tailscale0",
              kind: "tailscale",
            },
          ],
          sharedMembers: [],
        };
      },
      async setBinaryPath() {
        return this.getState();
      },
      async ensureBinary() {
        return this.getState();
      },
      async updateLocalServer() {
        return this.getState();
      },
      async suggestLocalPorts(input) {
        return {
          baseIp: input.baseIp,
          ipBindable: true,
          sshPort: input.preferredSshPort ?? 2222,
          webPort: input.preferredWebPort ?? 3000,
          sshPortChanged: false,
          webPortChanged: false,
        };
      },
      async probeLocalAgents() {
        return this.getState();
      },
      async saveRemoteServer() {
        return this.getState();
      },
      async deleteRemoteServer() {
        return this.getState();
      },
      async toggleRemoteServer() {
        return this.getState();
      },
      async probeRemoteServer() {
        return this.getState();
      },
      async listDshRemoteDevices() {
        return [];
      },
      async installAcpAdapter() {
        return this.getState();
      },
      async createSharedMember() {
        return this.getState();
      },
      async updateSharedMember() {
        return this.getState();
      },
      async deleteSharedMember() {
        return this.getState();
      },
    };

    const { createRoot } = await import("react-dom/client");
    root = createRoot(container!);

    await act(async () => {
      root!.render(
        React.createElement(AgentRemoteSettingsPage, { api: mockApi, locale: "zh" }),
      );
    });

    expect(container!.querySelector('[data-testid="dsh-remote-status"]')?.textContent).toBe("未安装或未启用");
    // Installed adapters still show the package name and copy action.
    const adapter = container!.querySelector('[data-testid="optional-acp-adapter"]')!;
    expect(adapter.querySelector('[data-testid="acp-adapter-package"]')?.textContent).toBe("@zaimokuza/dsh-acp-adapter");
    expect(adapter.querySelector('[data-testid="acp-adapter-status"]')?.textContent).toBe("已安装");
    expect(adapter.querySelector('[data-testid="copy-acp-package"]')).toBeTruthy();
    // The runtime remains accessible when no custom path is set
    expect(container!.querySelector('[data-testid="binary-footer-section"]')).toBeTruthy();
    // The remote empty state explains both available transports.
    expect(container!.querySelector('[data-testid="remote-servers-empty"]')?.textContent).toContain("IP 直连");
    expect(container!.querySelector('[data-testid="local-agent-badges"]')).toBeNull();

    // First-enable modal in zh locale shows Chinese title/button & strict NIC order with semantic prefixes
    const zhLocalSwitch = container!.querySelector(
      '[data-testid="local-enabled-switch"] button[role="switch"]',
    ) as HTMLButtonElement;
    await act(async () => {
      zhLocalSwitch.click();
    });
    const zhModal = container!.querySelector(
      '[data-testid="local-sharing-section"] .ar-inline-editor',
    ) as HTMLElement;
    expect(zhModal?.getAttribute("aria-label")).toBe("开启 IP 直连");
    expect(
      container!.querySelector('[data-testid="local-apply-ports-btn"]')?.textContent,
    ).toBe("开启");
    const zhIpSelect = container!.querySelector(
      '[data-testid="local-ip-select"]',
    ) as HTMLSelectElement;
    expect([...zhIpSelect.options].map((o) => o.textContent)).toEqual([
      "Tailscale · 100.64.1.2",
      "局域网 · 10.0.0.5 (wlan0)",
      "局域网 · 192.168.1.10 (eth0)",
      "公网 · 203.0.113.9",
      "所有网卡 · 0.0.0.0",
      "本机 (localhost) · 127.0.0.1",
      "自定义 IP...",
    ]);
    await act(async () => {
      (
        container!.querySelector(
          '[data-testid="local-modal-cancel"]',
        ) as HTMLButtonElement
      ).click();
    });

    // Open add server modal with dshRemoteClient.available=false -> no transport SegmentedControl
    const addBtn = container!.querySelector(
      '[data-testid="add-remote-server-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      addBtn.click();
    });
    expect(container!.querySelector('[data-testid="remote-transport-section"]')).toBeNull();
  });

  it("falls back synchronously to execCommand copy in non-HTTPS contexts, respects modal focus trap, never fakes Copied on failure, and degrades paste UI safely", async () => {
    const { AgentRemoteSettingsPage } = await import(
      "../src/client/settings-page.tsx"
    );
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import(
      "../src/shared/types.ts"
    );

    // Simulate non-HTTPS IP access (e.g. http://159.195.245.151:3080)
    Object.defineProperty(domWindow!, "isSecureContext", {
      configurable: true,
      value: false,
    });
    Object.defineProperty(domWindow!.navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });

    interface CopyCapture {
      value: string;
      parentRole: string | null;
      inDialog: boolean;
      readOnly: boolean;
      ariaHidden: string | null;
      syncDuringClick: boolean;
    }

    const captures: CopyCapture[] = [];
    let execCommandResult = true;
    let inClickHandler = false;

    const origExecCommand = (
      domWindow!.document as unknown as {
        execCommand?: (cmd: string) => boolean;
      }
    ).execCommand;

    Object.defineProperty(domWindow!.document, "execCommand", {
      configurable: true,
      writable: true,
      value: (cmd: string) => {
        if (cmd !== "copy") return false;
        const active = domWindow!.document.activeElement as unknown as
          | HTMLTextAreaElement
          | null;
        const parent = active?.parentElement ?? null;
        captures.push({
          value: active?.value ?? "",
          parentRole: parent?.getAttribute("role") ?? null,
          inDialog: Boolean(active?.closest('[role="dialog"]')),
          readOnly: Boolean(active?.readOnly),
          ariaHidden: active?.getAttribute("aria-hidden") ?? null,
          syncDuringClick: inClickHandler,
        });
        return execCommandResult;
      },
    });

    try {
      const mockApi: AgentRemoteRpcApi = {
        ...optionalRpcStubs,
        async getState() {
          return {
            hostname: "prod-http-box",
            settings: {
              localServer: {
                ...DEFAULT_LOCAL_SERVER_CONFIG,
                configured: true,
                enabled: true,
                baseIp: "159.195.245.151",
                sshPort: 2222,
                webPort: 3000,
              },
              remoteServers: [],
            },
            binary: {
              state: "ready",
              binaryPath: "/cache/agent-remote",
              version: "0.1.0",
              source: "cache",
              downloadedBytes: 100,
              totalBytes: 100,
              percent: 100,
              error: null,
            },
            localServer: {
              status: "running",
              pid: 4321,
              webUrl: "http://159.195.245.151:3000",
              sshAddress: "159.195.245.151:2222",
              sshFingerprint: "SHA256:httpboxfp",
              initialAdminPassword: "init-secret-pw-999",
              error: null,
              agents: [],
            },
            acpAdapterInstalled: false,
            acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6",
            syncedEntryIds: [],
            dshRemoteHost: { installed: false, registered: false },
            dshRemoteClient: { available: true },
            networkInterfaces: [
              {
                address: "159.195.245.151",
                label: "Public · 159.195.245.151",
                interfaceName: "eth0",
                kind: "wan",
              },
            ],
            sharedMembers: [
              {
                id: "mem-bob",
                username: "bob",
                banned: false,
                disabledAgents: [],
                shareSecret: "bobSecret24CharsToken123",
              },
            ],
          };
        },
        async setBinaryPath() {
          return this.getState();
        },
        async ensureBinary() {
          return this.getState();
        },
        async updateLocalServer() {
          return this.getState();
        },
        async suggestLocalPorts(input) {
          return {
            baseIp: input.baseIp,
            ipBindable: true,
            sshPort: input.preferredSshPort ?? 2222,
            webPort: input.preferredWebPort ?? 3000,
            sshPortChanged: false,
            webPortChanged: false,
          };
        },
        async probeLocalAgents() {
          return this.getState();
        },
        async saveRemoteServer() {
          return this.getState();
        },
        async deleteRemoteServer() {
          return this.getState();
        },
        async toggleRemoteServer() {
          return this.getState();
        },
        async probeRemoteServer() {
          return this.getState();
        },
        async listDshRemoteDevices() {
          return [
            {
              id: "dev-p2p-1",
              name: "Office GPU",
              online: true,
              platform: "linux",
            },
          ];
        },
        async installAcpAdapter() {
          return this.getState();
        },
        async createSharedMember() {
          return this.getState();
        },
        async updateSharedMember() {
          return this.getState();
        },
        async deleteSharedMember() {
          return this.getState();
        },
      };

      const { createRoot } = await import("react-dom/client");
      root = createRoot(container!);

      await act(async () => {
        root!.render(
          React.createElement(AgentRemoteSettingsPage, {
            api: mockApi,
            locale: "zh",
          }),
        );
      });

      const expectedShareUri =
        "agent-remote://bob:bobSecret24CharsToken123@159.195.245.151:2222?fp=SHA256%3Ahttpboxfp";

      // 1. Click member-copy-uri-mem-bob in non-HTTPS context -> synchronous execCommand("copy") & shows "已复制"
      expect(container!.querySelector('[data-testid="copy-share-link-btn"]')).toBeNull();
      const copyShareBtn = container!.querySelector(
        '[data-testid="member-copy-uri-mem-bob"]',
      ) as HTMLButtonElement;
      expect(copyShareBtn).toBeTruthy();
      await act(async () => {
        inClickHandler = true;
        copyShareBtn.click();
        inClickHandler = false;
      });
      expect(captures).toHaveLength(1);
      expect(captures[0]!.value).toBe(expectedShareUri);
      expect(captures[0]!.syncDuringClick).toBe(true);
      expect(captures[0]!.readOnly).toBe(true);
      expect(captures[0]!.ariaHidden).toBe("true");
      expect(domWindow!.document.querySelectorAll("textarea")).toHaveLength(0);
      expect(copyShareBtn.textContent).toContain("已复制");

      // 2. Copy only the versioned package name, including in non-HTTPS contexts.
      const copyPackage = container!.querySelector('[data-testid="copy-acp-package"]') as HTMLButtonElement;
      expect(copyPackage.getAttribute("aria-label")).toBe("复制包名和版本号");
      await act(async () => {
        inClickHandler = true;
        copyPackage.click();
        inClickHandler = false;
      });
      expect(captures[1]?.value).toBe("@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6");
      expect(captures[1]?.value).toBe(container!.querySelector('[data-testid="acp-adapter-package"]')?.textContent);
      expect(captures[1]?.syncDuringClick).toBe(true);
      expect(copyPackage.getAttribute("aria-label")).toBe("已复制");

      // 3. When execCommand("copy") returns false -> button does NOT say "已复制" & error banner shows manual copy text
      execCommandResult = false;
      const copyShareBtnAfter = container!.querySelector(
        '[data-testid="member-copy-uri-mem-bob"]',
      ) as HTMLButtonElement;
      await act(async () => {
        copyShareBtnAfter.click();
      });
      expect(copyShareBtnAfter.textContent).not.toContain("已复制");
      expect(copyShareBtnAfter.textContent).toContain("复制连接串");
      const errorBanner = container!.querySelector(
        '[data-testid="agent-remote-error"]',
      ) as HTMLElement;
      expect(errorBanner).toBeTruthy();
      expect(errorBanner.textContent).toContain("复制失败，请手动复制：");
      expect(errorBanner.textContent).toContain(expectedShareUri);

      // 4. Open RemoteServerEditor in !canReadClipboard -> hides remote-paste-uri-btn, host input paste still auto-fills
      const addRemoteBtn = container!.querySelector(
        '[data-testid="add-remote-server-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        addRemoteBtn.click();
      });
      expect(
        container!.querySelector('[data-testid="remote-paste-uri-btn"]'),
      ).toBeNull();
      const hostInput = container!.querySelector(
        '[data-testid="remote-input-host"]',
      ) as HTMLInputElement;
      expect(hostInput).toBeTruthy();
      await act(async () => {
        setInputValue(
          hostInput,
          "agent-remote://alice@159.195.245.151:2222?fp=SHA256:httpfp&name=HTTP+Box",
        );
      });
      expect(hostInput.value).toBe("159.195.245.151:2222");
      expect(
        (
          container!.querySelector(
            '[data-testid="remote-input-username"]',
          ) as HTMLInputElement
        ).value,
      ).toBe("alice");
      expect(
        container!.querySelector('[data-testid="remote-preset-fingerprint"]')
          ?.textContent,
      ).toContain("SHA256:httpfp");

      // Adding a Remote device never offers SSH link paste, even without clipboard access.
      const p2pTab = container!.querySelector(
        "#ar-remote-transport-dsh-remote-p2p",
      ) as HTMLButtonElement;
      await act(async () => {
        p2pTab.click();
      });
      expect(
        container!.querySelector('[data-testid="remote-paste-uri-btn"]'),
      ).toBeNull();
      expect(container!.querySelector('[data-testid="remote-p2p-paste-input"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-input-username"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-input-password"]')).toBeNull();
      expect(container!.querySelector('[data-testid="stream-auth-help"]')?.textContent).toContain("dsh-agent-share");

      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="remote-modal-cancel"]',
          ) as HTMLButtonElement
        ).click();
      });

      // 6. Secure context: readText() throws NotAllowedError -> focuses #ar-remote-host & shows permission hint (not pasteInvalid); writeText() reject falls back to execCommand
      Object.defineProperty(domWindow!, "isSecureContext", {
        configurable: true,
        value: true,
      });
      Object.defineProperty(domWindow!.navigator, "clipboard", {
        configurable: true,
        value: {
          async writeText() {
            throw new DOMException("Write denied", "NotAllowedError");
          },
          async readText() {
            throw new DOMException("Read denied", "NotAllowedError");
          },
        },
      });
      execCommandResult = true;

      await act(async () => {
        copyShareBtnAfter.click();
      });
      expect(copyShareBtnAfter.textContent).toContain("已复制");

      await act(async () => {
        addRemoteBtn.click();
      });
      const pasteBtn = container!.querySelector(
        '[data-testid="remote-paste-uri-btn"]',
      ) as HTMLButtonElement;
      expect(pasteBtn).toBeTruthy();
      await act(async () => {
        pasteBtn.click();
      });
      const secureHostInput = container!.querySelector(
        '[data-testid="remote-input-host"]',
      ) as HTMLInputElement;
      expect(domWindow!.document.activeElement as unknown).toBe(secureHostInput);
      const modalForm = container!.querySelector(
        '[data-testid="remote-server-modal"]',
      ) as HTMLElement;
      expect(modalForm.textContent).toContain("Ctrl+V / ⌘V");
      expect(modalForm.textContent).not.toContain("未检测到有效的");
    } finally {
      Object.defineProperty(domWindow!.document, "execCommand", {
        configurable: true,
        writable: true,
        value: origExecCommand,
      });
    }
  });

  it("mounts ACP trigger busy uniform-dimming style on apply and removes it on cleanup", async () => {
    const clientMod = await import("../src/client/index.tsx");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");
    const { namespace } = createMockTypertRemoteNamespace({
      hostname: "busy-style-box",
      settings: {
        localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG },
        remoteServers: [],
      },
      binary: {
        state: "ready",
        binaryPath: "/opt/agent-remote",
        version: "0.1.0",
        source: "cache",
        downloadedBytes: 100,
        totalBytes: 100,
        percent: 100,
        error: null,
      },
      localServer: {
        status: "stopped",
        pid: null,
        webUrl: null,
        sshAddress: null,
        sshFingerprint: null,
        initialAdminPassword: null,
        error: null,
        agents: [],
      },
      acpAdapterInstalled: true,
      acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
      syncedEntryIds: [],
      dshRemoteHost: { installed: false, registered: false },
      dshRemoteClient: { available: false },
      networkInterfaces: [],
      sharedMembers: [],
    });

    const ctx: Record<string, unknown> = {
      locale: { getLocale: () => ({ active: "zh" }) },
      remote: {
        $mount: async () => () => {},
        agentRemote: namespace,
      },
    };

    expect(
      domWindow!.document.getElementById(clientMod.ACP_TRIGGER_BUSY_STYLE_ID),
    ).toBeNull();
    const cleanup = await clientMod.apply(
      ctx as unknown as Parameters<typeof clientMod.apply>[0],
    );
    try {
      const styleEl = domWindow!.document.getElementById(
        clientMod.ACP_TRIGGER_BUSY_STYLE_ID,
      );
      expect(styleEl).toBeTruthy();
      expect(styleEl!.textContent).toContain(
        'button:is([data-acp-agent-menu-trigger], [data-acp-expanded-setting]):is(:disabled, [aria-disabled="true"], [aria-busy="true"]) *',
      );
      expect(styleEl!.textContent).toContain(
        "color: var(--dsw-alias-label-dimmed) !important;",
      );
    } finally {
      await cleanup();
    }
    expect(
      domWindow!.document.getElementById(clientMod.ACP_TRIGGER_BUSY_STYLE_ID),
    ).toBeNull();
  });

  it("hides only the ACP workspace command hint and collapses an otherwise empty footer", async () => {
    const { mountAcpTriggerBusyStyle } = await import("../src/client/index.tsx");
    const doc = document;
    const release = mountAcpTriggerBusyStyle(doc);
    const menu = doc.createElement("div");
    menu.setAttribute("role", "menu");
    menu.innerHTML = `
      <div role="presentation">
        <button><span data-plugin="@zaimokuza/dsh-acp-adapter"><span>工作位置</span> <span>本机目录</span></span></button>
      </div>
      <div role="presentation"><div role="presentation">Agent 连接并公布命令后，可在这里查看。</div></div>`;
    const other = menu.cloneNode(true) as HTMLElement;
    other.querySelector("span span")!.textContent = "其他设置";
    doc.body.append(menu, other);
    const footer = menu.lastElementChild!;
    const hint = footer.firstElementChild!;
    const display = (el: Element) => doc.defaultView!.getComputedStyle(el).display;
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    await settle();
    expect(display(footer)).toBe("none");
    expect(display(menu.firstElementChild!)).not.toBe("none");
    expect(display(other.lastElementChild!)).not.toBe("none");

    hint.textContent = "Commands appear here when the connected Agent advertises them.";
    const status = doc.createElement("div");
    status.setAttribute("role", "presentation");
    status.textContent = "只读";
    footer.append(status);
    await settle();
    expect(display(footer)).not.toBe("none");
    expect(display(hint)).toBe("none");
    expect(display(status)).not.toBe("none");

    hint.textContent = "连接失败";
    const commands = doc.createElement("button");
    commands.textContent = "Agent 命令";
    menu.firstElementChild!.append(commands);
    await settle();
    expect(display(hint)).not.toBe("none");
    expect(display(commands)).not.toBe("none");
    hint.textContent = "Agent 连接并公布命令后，可在这里查看。";
    await settle();
    expect(display(hint)).toBe("none");
    release?.();
    expect(menu.querySelector("[data-agent-share-command-hint]")).toBeNull();
    expect(display(hint)).not.toBe("none");
  });

  it("polls during a manual runtime download and imports a member link with its password", async () => {
    const { AgentRemoteSettingsPage } = await import("../src/client/settings-page.tsx");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");
    const { createRoot } = await import("react-dom/client");

    let pollCount = 0;
    let releaseDownload: (() => void) | undefined;
    const savedRemoteInputs: Array<{ username?: string; password?: string }> = [];
    let binaryState: "idle" | "checking" | "downloading" | "ready" = "idle";
    let binaryPercent: number | null = null;
    let exposeLocalRuntime = true;

    const mockApi: AgentRemoteRpcApi = {
      ...optionalRpcStubs,
      async getState() {
        if (binaryState === "checking") {
          pollCount += 1;
          binaryState = "downloading";
          binaryPercent = 50;
        } else if (binaryState === "downloading") {
          pollCount += 1;
          binaryState = "ready";
          binaryPercent = 100;
          releaseDownload?.();
        }
        return {
          hostname: "stage19-ui-box",
          settings: {
            localServer: {
              ...DEFAULT_LOCAL_SERVER_CONFIG,
              exposeLocalRuntime,
            },
            remoteServers: [],
          },
          binary: {
            state: binaryState,
            binaryPath: binaryState === "ready" ? "/cache/agent-remote" : null,
            version: "0.1.0",
            source: binaryState === "ready" ? "download" : null,
            downloadedBytes: binaryPercent ?? 0,
            totalBytes: 100,
            percent: binaryPercent,
            error: null,
          },
          localServer: {
            status: "stopped",
            pid: null,
            webUrl: null,
            sshAddress: null,
            sshFingerprint: null,
            initialAdminPassword: null,
            error: null,
            agents: [],
          },
          acpAdapterInstalled: false,
          acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6",
          syncedEntryIds: [],
          dshRemoteHost: { installed: false, registered: false },
          dshRemoteClient: { available: false },
          networkInterfaces: [],
          sharedMembers: [],
        };
      },
      async setBinaryPath() {
        return this.getState();
      },
      async ensureBinary() {
        binaryState = "checking";
        binaryPercent = 0;
        await new Promise<void>(resolve => { releaseDownload = resolve; });
        return this.getState();
      },
      async updateLocalServer(patch) {
        if (patch.exposeLocalRuntime !== undefined) {
          exposeLocalRuntime = patch.exposeLocalRuntime;
        }
        return this.getState();
      },
      async suggestLocalPorts(input) {
        return {
          baseIp: input.baseIp,
          ipBindable: true,
          sshPort: input.preferredSshPort ?? 2222,
          webPort: input.preferredWebPort ?? 3000,
          sshPortChanged: false,
          webPortChanged: false,
        };
      },
      async probeLocalAgents() {
        return this.getState();
      },
      async saveRemoteServer(input) {
        savedRemoteInputs.push({ username: input.username, password: input.password });
        return this.getState();
      },
      async deleteRemoteServer() {
        return this.getState();
      },
      async toggleRemoteServer() {
        return this.getState();
      },
      async probeRemoteServer() {
        return this.getState();
      },
      async listDshRemoteDevices() {
        return [];
      },
      async installAcpAdapter() {
        return this.getState();
      },
      async createSharedMember() {
        return this.getState();
      },
      async updateSharedMember() {
        return this.getState();
      },
      async deleteSharedMember() {
        return this.getState();
      },
    };

    root = createRoot(container!);

    await act(async () => {
      root!.render(
        React.createElement(AgentRemoteSettingsPage, {
          api: mockApi,
          locale: "zh",
        }),
      );
    });

    expect(container!.querySelector('[data-testid="local-expose-runtime-section"]')).toBeTruthy();
    expect(container!.querySelector('[data-testid="local-expose-switch"]')).toBeTruthy();
    expect(container!.querySelector('[data-testid="local-runtime-download-btn"]')).toBeTruthy();
    const packageName = container!.querySelector('[data-testid="acp-adapter-package"]')!;
    expect(packageName.textContent).toBe("@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6");
    expect(packageName.getAttribute("title")).toBe("@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6");

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="local-runtime-download-btn"]')!.click();
    });

    // Wait for 400ms polling ticks to advance checking -> downloading -> ready
    await act(async () => {
      await new Promise((r) => setTimeout(r, 950));
    });
    expect(pollCount).toBeGreaterThanOrEqual(2);
    expect(container!.querySelector('[data-testid="local-runtime-download-btn"]')).toBeNull();

    // RemoteServerEditor pasting member URI with password auto-fills password and passes it to saveRemoteServer
    const addRemoteBtn = container!.querySelector(
      '[data-testid="add-remote-server-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      addRemoteBtn.click();
    });
    const hostInput = container!.querySelector(
      '[data-testid="remote-input-host"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(
        hostInput,
        "agent-remote://alice:mySecret24CharsToken1234@10.0.0.2:2222?fp=SHA256:fp1",
      );
    });
    const pwdInput = container!.querySelector(
      '[data-testid="remote-input-password"]',
    ) as HTMLInputElement;
    expect(pwdInput.value).toBe("mySecret24CharsToken1234");
    const saveRemoteBtn = container!.querySelector(
      '[data-testid="remote-modal-save"]',
    ) as HTMLButtonElement;
    await act(async () => {
      saveRemoteBtn.click();
    });
    expect(savedRemoteInputs.at(-1)?.username).toBe("alice");
    expect(savedRemoteInputs.at(-1)?.password).toBe("mySecret24CharsToken1234");
  });

  it("keeps local Agent controls interactive while the runtime downloads", async () => {
    const { AgentRemoteSettingsPage } = await import("../src/client/settings-page.tsx");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");
    const { createRoot } = await import("react-dom/client");

    let backendBinaryReady = false;
    let releaseEnsureBinary: (() => void) | null = null;

    const mockApi: AgentRemoteRpcApi = {
      ...optionalRpcStubs,
      async getState() {
        return {
          hostname: "stage19-reg-box",
          settings: {
            localServer: {
              ...DEFAULT_LOCAL_SERVER_CONFIG,
              exposeLocalRuntime: true,
            },
            remoteServers: [],
          },
          binary: {
            state: backendBinaryReady ? "ready" : "idle",
            binaryPath: backendBinaryReady ? "/cache/agent-remote" : null,
            version: "0.1.0",
            source: backendBinaryReady ? "download" : null,
            downloadedBytes: backendBinaryReady ? 100 : 0,
            totalBytes: 100,
            percent: backendBinaryReady ? 100 : null,
            error: null,
          },
          localServer: {
            status: "stopped",
            pid: null,
            webUrl: null,
            sshAddress: null,
            sshFingerprint: null,
            initialAdminPassword: null,
            error: null,
            agents: [],
          },
          acpAdapterInstalled: true,
          acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
          syncedEntryIds: [],
          dshRemoteHost: { installed: false, registered: false },
          dshRemoteClient: { available: false },
          networkInterfaces: [],
          sharedMembers: [],
        };
      },
      async setBinaryPath() {
        return this.getState();
      },
      async ensureBinary() {
        await new Promise<void>((resolve) => {
          releaseEnsureBinary = resolve;
        });
        backendBinaryReady = true;
        return this.getState();
      },
      async updateLocalServer() {
        return this.getState();
      },
      async suggestLocalPorts(input) {
        return {
          baseIp: input.baseIp,
          ipBindable: true,
          sshPort: input.preferredSshPort ?? 2222,
          webPort: input.preferredWebPort ?? 3000,
          sshPortChanged: false,
          webPortChanged: false,
        };
      },
      async probeLocalAgents() {
        return this.getState();
      },
      async saveRemoteServer() {
        return this.getState();
      },
      async deleteRemoteServer() {
        return this.getState();
      },
      async toggleRemoteServer() {
        return this.getState();
      },
      async probeRemoteServer() {
        return this.getState();
      },
      async listDshRemoteDevices() {
        return [];
      },
      async installAcpAdapter() {
        return this.getState();
      },
      async createSharedMember() {
        return this.getState();
      },
      async updateSharedMember() {
        return this.getState();
      },
      async deleteSharedMember() {
        return this.getState();
      },
    };

    root = createRoot(container!);

    await act(async () => {
      root!.render(
        React.createElement(AgentRemoteSettingsPage, {
          api: mockApi,
          locale: "zh",
        }),
      );
    });
    const downloadBtn = container!.querySelector(
      '[data-testid="local-runtime-download-btn"]',
    ) as HTMLButtonElement;
    const exposeSwitch = container!.querySelector(
      '[data-testid="local-expose-switch"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(downloadBtn.disabled).toBe(false);
    expect(exposeSwitch.disabled).toBe(false);

    await act(async () => {
      downloadBtn.click();
    });
    // While ensureBinary() is in-flight: download button is disabled, other switches stay interactive!
    expect(downloadBtn.disabled).toBe(true);
    expect(exposeSwitch.disabled).toBe(false);

    await act(async () => {
      releaseEnsureBinary?.();
    });
    expect(container!.querySelector('[data-testid="local-runtime-download-btn"]')).toBeNull();
  });
});

it("restores the stock DSH picker only for synced ACP routes and releases it on adapter unload", async () => {
  const { installNativePermission } = await import("../src/client/native-permission.tsx");
  const { createRoot } = await import("react-dom/client");
  const select = mock(() => {});
  const inject = () => ({ select });
  const native = {
    module: "@deepseek-ai/dsh-client-ui-permission-presets",
    locale: "permission.access", inject,
    component: ({ select }: { select: () => void }) => <button onClick={select}>Full access</button>,
  };
  let wrapped = true;
  let update!: () => void;
  let Picker!: React.ComponentType<any>;
  const release = mock(() => {});
  const stop = mock(() => {});
  const dispose = installNativePermission({
    inject: (_slot, setup) => setup(),
    subscribe: (_slot, listener) => { update = listener; return stop; },
    entries: () => [native],
    entriesOfSlot: () => wrapped ? [{ ...native, registrant: "acp-native-permission" }] : [native],
    register(options, component) {
      expect(options.inject).toBe(inject);
      expect(options.locale).toBe(native.locale);
      Picker = component;
      return release;
    },
  }, async () => ["ar-office-codex"], () => undefined);
  root = createRoot(container!);
  const render = async (provider: string) => {
    await act(async () => {
      root!.render(<Picker sessionId="s" {...inject()} useProjection={() => ({ next: { provider } })} />);
    });
  };
  await render("acp-ar-office-codex");
  expect(container!.textContent).toBe("Full access");
  container!.querySelector("button")!.click();
  expect(select).toHaveBeenCalledTimes(1);
  for (const provider of ["acp-ar-other", "acp-codex", "deepseek"]) {
    await render(provider);
    expect(container!.textContent).toBe("");
  }
  wrapped = false;
  update();
  expect(release).toHaveBeenCalledTimes(1);
  dispose?.();
  expect(stop).toHaveBeenCalledTimes(1);
});

describe("On-demand local OAR agent scan & per-agent toggle UI", () => {
  it("defaults to [Scan Local Agents] without leaking badges, expands with all-off per-agent toggles, updates individual toggles, and collapses on master off in both layouts", async () => {
    const { AgentRemoteSettingsPage } = await import(
      "../src/client/settings-page.tsx"
    );
    const { ACP_ADAPTER_PACKAGE, DEFAULT_LOCAL_SERVER_CONFIG } = await import(
      "../src/shared/types.ts"
    );
    const { createRoot } = await import("react-dom/client");

    const probedAgents = [
      {
        id: "claude",
        name: "Claude Code",
        via: "executable" as const,
        version: "2.1.0",
      },
      {
        id: "codex",
        name: "Codex",
        via: "executable" as const,
        version: "1.4.0",
      },
    ];

    let localCfg: import("../src/shared/types.ts").LocalServerConfig = {
      ...DEFAULT_LOCAL_SERVER_CONFIG,
      enabled: false,
      exposeLocalRuntime: false,
    };
    let agentsState = [...probedAgents];
    const updateCalls: Array<Partial<import("../src/shared/types.ts").LocalServerConfig>> = [];

    const buildSnap = (): PluginStateSnapshot => ({
      hostname: "dev-box",
      settings: {
        localServer: { ...localCfg },
        remoteServers: [],
      },
      binary: {
        state: "ready",
        binaryPath: "/usr/local/bin/agent-remote",
        version: "latest",
        source: "cache",
        downloadedBytes: 0,
        totalBytes: null,
        percent: 100,
        error: null,
      },
      localServer: {
        status: "stopped",
        pid: null,
        webUrl: null,
        sshAddress: null,
        sshFingerprint: null,
        initialAdminPassword: null,
        error: null,
        agents: [...agentsState],
      },
      acpAdapterInstalled: true,
      acpAdapterRecommendedSpec: ACP_ADAPTER_PACKAGE,
      syncedEntryIds: localCfg.exposeLocalRuntime
        ? (localCfg.enabledLocalAgents ?? []).map((id) => `ar-local-${id}`)
        : [],
      dshRemoteHost: { installed: false, registered: false },
      dshRemoteClient: { available: false },
      networkInterfaces: [],
      sharedMembers: [],
    });

    const mockApi = {
      async getState() {
        return buildSnap();
      },
      async updateLocalServer(
        patch: Partial<import("../src/shared/types.ts").LocalServerConfig>,
      ) {
        updateCalls.push(patch);
        localCfg = {
          ...localCfg,
          ...patch,
          ...(patch.exposeLocalRuntime === false ? { enabledLocalAgents: [] } : {}),
        };
        if (patch.exposeLocalRuntime === true) {
          agentsState = [...probedAgents];
        } else if (patch.exposeLocalRuntime === false) {
          agentsState = [];
        }
        return buildSnap();
      },
      async probeLocalAgents() {
        agentsState = [...probedAgents];
        return buildSnap();
      },
      async listDshRemoteDevices() {
        return [];
      },
    } as unknown as AgentRemoteRpcApi;

    root = createRoot(container!);
    await act(async () => {
      root!.render(
        React.createElement(AgentRemoteSettingsPage, {
          api: mockApi,
          locale: "zh",
        }),
      );
    });

    const section = () =>
      container!.querySelector(
        '[data-testid="local-expose-runtime-section"]',
      ) as HTMLElement;

    expect(section().textContent).toContain(`依赖 ${ACP_ADAPTER_PACKAGE}`);
    // 1. Default collapsed state: only [扫描本机 Agent] button, NO badges, NO master switch
    expect(section().classList.contains("ar-feature-expanded")).toBe(false);
    expect(section().querySelector('[data-testid="local-agent-badges"]')).toBeNull();
    expect(section().querySelector('[data-testid="local-expose-switch"]')).toBeNull();
    const scanBtn = section().querySelector(
      '[data-testid="local-scan-agents-btn"]',
    ) as HTMLButtonElement;
    expect(scanBtn).toBeTruthy();
    expect(scanBtn.textContent).toBe("扫描本机 Agent");

    // 2. Click [扫描本机 Agent] -> expands, shows rescan + master switch + per-agent switches all OFF
    await act(async () => {
      scanBtn.click();
    });
    expect(updateCalls[0]).toEqual({
      exposeLocalRuntime: true,
      enabledLocalAgents: [],
    });
    expect(section().classList.contains("ar-feature-expanded")).toBe(true);
    expect(section().querySelector('[data-testid="local-scan-agents-btn"]')).toBeNull();
    expect(
      section().querySelector('[data-testid="local-refresh-agents-btn"]')?.textContent,
    ).toBe("重新扫描");
    const masterSwitch = section().querySelector(
      '[data-testid="local-expose-switch"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(masterSwitch.getAttribute("aria-checked")).toBe("true");
    expect(
      section()
        .querySelector('[data-testid="local-agent-toggle-claude"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      section()
        .querySelector('[data-testid="local-agent-toggle-codex"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");

    // 3. Switch to Grouped layout and verify expanded state persists cleanly
    const tabsLayoutBtn = container!.querySelector(
      "#ar-layout-tabs",
    ) as HTMLButtonElement;
    await act(async () => {
      tabsLayoutBtn.click();
    });
    expect(section().classList.contains("ar-feature-expanded")).toBe(true);

    // 4. Toggle claude ON -> only claude enabled
    await act(async () => {
      (
        section().querySelector(
          '[data-testid="local-agent-toggle-claude"] [role="switch"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(updateCalls[1]).toEqual({ enabledLocalAgents: ["claude"] });
    expect(
      section()
        .querySelector('[data-testid="local-agent-toggle-claude"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      section()
        .querySelector('[data-testid="local-agent-toggle-codex"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");

    // 5. Toggle claude OFF -> []
    await act(async () => {
      (
        section().querySelector(
          '[data-testid="local-agent-toggle-claude"] [role="switch"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(updateCalls[2]).toEqual({ enabledLocalAgents: [] });
    expect(
      section()
        .querySelector('[data-testid="local-agent-toggle-claude"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");

    // 6. Toggle master switch OFF -> collapses back to [扫描本机 Agent]
    await act(async () => {
      (
        section().querySelector(
          '[data-testid="local-expose-switch"] [role="switch"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(updateCalls[3]).toEqual({
      exposeLocalRuntime: false,
      enabledLocalAgents: [],
    });
    expect(section().classList.contains("ar-feature-expanded")).toBe(false);
    expect(section().querySelector('[data-testid="local-expose-switch"]')).toBeNull();
    expect(section().querySelector('[data-testid="local-agent-badges"]')).toBeNull();
    expect(section().querySelector('[data-testid="local-scan-agents-btn"]')).toBeTruthy();
  });

  it("keeps polling during first-time no-binary scan without getting stuck on empty agents, and renders legacy undefined enabledLocalAgents as ON with per-agent toggle off", async () => {
    const { AgentRemoteSettingsPage } = await import(
      "../src/client/settings-page.tsx"
    );
    const { ACP_ADAPTER_PACKAGE, DEFAULT_LOCAL_SERVER_CONFIG } = await import(
      "../src/shared/types.ts"
    );
    const { createRoot } = await import("react-dom/client");

    const probedAgents = [
      {
        id: "claude",
        name: "Claude Code",
        via: "executable" as const,
        version: "2.1.0",
      },
      {
        id: "codex",
        name: "Codex",
        via: "executable" as const,
        version: "1.4.0",
      },
    ];

    // Part A: First-time no-binary scan -> poll tick sees binary=ready & agents=[],
    // then updateLocalServer resolves with populated agents; UI must show all agents.
    let binaryState: PluginStateSnapshot["binary"]["state"] = "idle";
    let localCfg: import("../src/shared/types.ts").LocalServerConfig = {
      ...DEFAULT_LOCAL_SERVER_CONFIG,
      enabled: false,
      exposeLocalRuntime: false,
    };
    let agentsState: typeof probedAgents = [];
    let pollCalls = 0;
    let resolveScan!: (snap: PluginStateSnapshot) => void;

    const buildSnap = (): PluginStateSnapshot => ({
      hostname: "dev-box",
      settings: {
        localServer: { ...localCfg },
        remoteServers: [],
      },
      binary: {
        state: binaryState,
        binaryPath: binaryState === "ready" ? "/usr/local/bin/agent-remote" : null,
        version: "latest",
        source: binaryState === "ready" ? "download" : null,
        downloadedBytes: binaryState === "ready" ? 100 : 50,
        totalBytes: 100,
        percent: binaryState === "ready" ? 100 : 50,
        error: null,
      },
      localServer: {
        status: "stopped",
        pid: null,
        webUrl: null,
        sshAddress: null,
        sshFingerprint: null,
        initialAdminPassword: null,
        error: null,
        agents: [...agentsState],
      },
      acpAdapterInstalled: true,
      acpAdapterRecommendedSpec: ACP_ADAPTER_PACKAGE,
      syncedEntryIds: [],
      dshRemoteHost: { installed: false, registered: false },
      dshRemoteClient: { available: false },
      networkInterfaces: [],
      sharedMembers: [],
    });

    const mockApiA = {
      async getState() {
        pollCalls += 1;
        // On poll tick during download+probe window, binary flips ready BEFORE agents arrive
        if (pollCalls >= 2) {
          binaryState = "ready";
        }
        return buildSnap();
      },
      updateLocalServer(patch: Partial<import("../src/shared/types.ts").LocalServerConfig>) {
        binaryState = "downloading";
        localCfg = { ...localCfg, ...patch };
        return new Promise<PluginStateSnapshot>((resolve) => {
          resolveScan = resolve;
        });
      },
      async listDshRemoteDevices() {
        return [];
      },
    } as unknown as AgentRemoteRpcApi;

    root = createRoot(container!);
    await act(async () => {
      root!.render(
        React.createElement(AgentRemoteSettingsPage, {
          api: mockApiA,
          locale: "zh",
        }),
      );
    });

    const scanBtn = container!.querySelector(
      '[data-testid="local-scan-agents-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      scanBtn.click();
    });

    // Let 400ms poll tick observe binary=ready with empty agents while scan RPC is still in-flight
    await act(async () => {
      await new Promise((r) => setTimeout(r, 480));
    });
    expect(pollCalls).toBeGreaterThanOrEqual(2);

    // Now the scan RPC completes with populated agents
    await act(async () => {
      binaryState = "ready";
      agentsState = [...probedAgents];
      resolveScan(buildSnap());
    });

    expect(
      container!.querySelector('[data-testid="local-agent-toggle-claude"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      container!.querySelector('[data-testid="local-agent-toggle-codex"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");

    // Part B: Legacy config (exposeLocalRuntime: true, enabledLocalAgents: undefined)
    // shows all probed agents as ON and supports toggling one off.
    let legacyCfg: import("../src/shared/types.ts").LocalServerConfig = {
      ...DEFAULT_LOCAL_SERVER_CONFIG,
      enabled: false,
      exposeLocalRuntime: true,
    };
    const legacyUpdates: Array<Partial<import("../src/shared/types.ts").LocalServerConfig>> = [];
    const buildLegacySnap = (): PluginStateSnapshot => ({
      ...buildSnap(),
      binary: { ...buildSnap().binary, state: "ready", binaryPath: "/usr/local/bin/agent-remote" },
      settings: {
        localServer: { ...legacyCfg },
        remoteServers: [],
      },
      localServer: {
        ...buildSnap().localServer,
        agents: [...probedAgents],
      },
    });

    const mockApiB = {
      async getState() {
        return buildLegacySnap();
      },
      async updateLocalServer(
        patch: Partial<import("../src/shared/types.ts").LocalServerConfig>,
      ) {
        legacyUpdates.push(patch);
        legacyCfg = { ...legacyCfg, ...patch };
        return buildLegacySnap();
      },
      async listDshRemoteDevices() {
        return [];
      },
    } as unknown as AgentRemoteRpcApi;

    await act(async () => {
      root!.render(
        React.createElement(AgentRemoteSettingsPage, {
          api: mockApiB,
          locale: "zh",
        }),
      );
    });

    // Both switches must render as checked="true" for legacy undefined enabledLocalAgents
    const legacyClaude = container!.querySelector(
      '[data-testid="local-agent-toggle-claude"] [role="switch"]',
    ) as HTMLButtonElement;
    const legacyCodex = container!.querySelector(
      '[data-testid="local-agent-toggle-codex"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(legacyClaude.getAttribute("aria-checked")).toBe("true");
    expect(legacyCodex.getAttribute("aria-checked")).toBe("true");

    // Toggle claude OFF -> persists explicit enabledLocalAgents: ["codex"]
    await act(async () => {
      legacyClaude.click();
    });
    expect(legacyUpdates[0]).toEqual({ enabledLocalAgents: ["codex"] });
    expect(
      container!
        .querySelector('[data-testid="local-agent-toggle-claude"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      container!
        .querySelector('[data-testid="local-agent-toggle-codex"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
  });
});
