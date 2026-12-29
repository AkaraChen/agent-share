import * as React from "react";
import { Input, Switch } from "@deepseek-ai/dsh-client-ui-primitives/client";
import type { AgentRemoteRpcApi, AllowedModels, ProbedAgentInfo, SharedAgentModel } from "../shared/types.ts";
import type { LocaleBundle } from "./i18n.ts";

type Labels = LocaleBundle["members"]["models"];
type Catalog = SharedAgentModel[] | "loading" | "failed";

export function useMemberModels(
  initial: AllowedModels | undefined,
  disabled: Set<string>,
  load: AgentRemoteRpcApi["listLocalAgentModels"],
) {
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [catalogs, setCatalogs] = React.useState<Record<string, Catalog>>({});
  // Missing means "all". An empty selection exists only in the editor.
  const [draft, setDraft] = React.useState<AllowedModels>(initial ?? {});

  function toggle(id: string) {
    if (expanded === id) {
      setExpanded(null);
      return;
    }
    setExpanded(id);
    if (catalogs[id] === undefined || catalogs[id] === "failed") {
      const store = (value: Catalog) => setCatalogs(prev => ({ ...prev, [id]: value }));
      store("loading");
      void load(id).then(store, () => store("failed"));
    }
  }

  function select(id: string, ids: string[] | undefined) {
    setDraft(prev => {
      const next = { ...prev };
      if (ids) next[id] = ids;
      else delete next[id];
      return next;
    });
  }

  const selected: AllowedModels = {};
  const allowedModels: AllowedModels = {};
  let invalid = false;
  for (const [id, ids] of Object.entries(draft)) {
    if (disabled.has(id)) continue;
    const catalog = catalogs[id];
    const available = Array.isArray(catalog) && catalog.length
      ? new Set(catalog.map(model => model.id)) : undefined;
    const visible = available ? ids.filter(model => available.has(model)) : ids;
    selected[id] = visible;
    if (!visible.length) invalid = true;
    // Only an explicit select-all removes the key. A shrinking catalog must
    // never turn an untouched restriction into unrestricted access.
    allowedModels[id] = ids;
  }
  return { expanded, toggle, select, selected, catalogs, invalid, allowedModels };
}

function modelStatus(labels: Labels, count?: number, total?: number) {
  if (total === 0) return { state: "default", text: labels.default };
  if (count === undefined) return { state: "all", text: labels.all };
  if (count === 0) return { state: "empty", text: labels.none };
  return {
    state: "restricted",
    text: total ? `${count} / ${total}` : labels.count.replace("{count}", String(count)),
  };
}

export function MemberModelRow({
  agent, allowed, models, labels, busy, onToggle,
}: {
  agent: ProbedAgentInfo;
  allowed: boolean;
  models: ReturnType<typeof useMemberModels>;
  labels: Labels;
  busy: boolean;
  onToggle: (allowed: boolean) => void;
}) {
  const { id, name } = agent;
  const panelId = `ar-models-${id}`;
  const expanded = allowed && models.expanded === id;
  const catalog = models.catalogs[id];
  const total = Array.isArray(catalog) ? catalog.length : undefined;
  const selected = models.selected[id];
  const status = modelStatus(labels, selected?.length, total);

  return (
    <div>
      <div className="ar-member-agent" data-testid={`member-agent-toggle-${id}`}
        onClick={() => { if (allowed && !busy) models.toggle(id); }}>
        <button type="button" className="ar-model-trigger" disabled={!allowed || busy}
          aria-expanded={expanded} aria-controls={expanded ? panelId : undefined}>
          <span className="ar-model-chevron" aria-hidden="true" data-dim={!allowed || total === 0}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 4l4 4-4 4" />
            </svg>
          </span>
          <span className="ar-model-agent-name">{name}</span>
          {allowed && <span className="ar-model-status" data-state={status.state}>{status.text}</span>}
        </button>
        <span className="ar-model-switch" onClick={e => e.stopPropagation()}>
          <Switch checked={allowed} disabled={busy} label={name} onChange={onToggle} />
        </span>
      </div>
      {expanded && (
        <div id={panelId} className="ar-model-panel">
          <MemberModelPicker catalog={catalog} selected={selected} onSelect={ids => models.select(id, ids)}
            labels={labels} busy={busy} />
        </div>
      )}
      {status.state === "empty" && <div className="ar-model-warning" role="alert">{labels.required}</div>}
    </div>
  );
}

function MemberModelPicker({
  catalog, selected, onSelect, labels, busy,
}: {
  catalog: Catalog | undefined;
  selected?: string[];
  onSelect: (ids: string[] | undefined) => void;
  labels: Labels;
  busy: boolean;
}) {
  const [search, setSearch] = React.useState("");
  if (!Array.isArray(catalog) || !catalog.length) {
    const message = catalog === "failed" ? labels.failed
      : !catalog || catalog === "loading" ? labels.loading : labels.unavailable;
    return <div className="ar-model-note" role="status">{message}</div>;
  }

  // Filtering changes visibility only. Both bulk actions apply to the entire catalog.
  const ids = catalog.map(model => model.id);
  const checked = new Set(selected ?? ids);
  const all = checked.size === ids.length;
  const query = search.trim().toLowerCase();
  const matches = catalog.filter(({ name, id }) =>
    name.toLowerCase().includes(query) || id.toLowerCase().includes(query),
  );
  return (
    <>
      <div className="ar-model-toolbar">
        {catalog.length > 6 ? (
          <Input type="search" value={search} placeholder={labels.search} aria-label={labels.search}
            onChange={e => setSearch(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }} />
        ) : (
          <span>{all ? labels.allHint : labels.selected.replace("{count}", String(checked.size))}</span>
        )}
        <div className="ar-model-actions">
          {!all && <button type="button" disabled={busy} onClick={() => onSelect(undefined)}>{labels.all}</button>}
          <button type="button" disabled={busy} onClick={() => onSelect([])}>{labels.clear}</button>
        </div>
      </div>
      <div className="ar-model-options">
        {matches.map(model => (
          <label key={model.id} title={model.id}>
            <span>{model.name}</span>
            <input type="checkbox" value={model.id} disabled={busy} checked={checked.has(model.id)}
              onChange={e => {
                const next = ids.filter(id => id === model.id ? e.target.checked : checked.has(id));
                onSelect(next.length === ids.length ? undefined : next);
              }} />
          </label>
        ))}
        {!matches.length && <div className="ar-model-note">{labels.noMatches}</div>}
      </div>
    </>
  );
}
