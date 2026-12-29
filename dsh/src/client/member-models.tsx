import * as React from "react";
import { Input, SegmentedControl } from "@deepseek-ai/dsh-client-ui-primitives/client";
import type { AgentRemoteRpcApi, AllowedModels, ProbedAgentInfo, SharedAgentModel } from "../shared/types.ts";
import type { LocaleBundle } from "./i18n.ts";

type Labels = LocaleBundle["members"]["models"];
type Catalog = SharedAgentModel[] | "loading" | "failed";

export function useMemberModels(
  initial: AllowedModels | undefined,
  disabled: Set<string>,
  agents: ProbedAgentInfo[],
  load: AgentRemoteRpcApi["listLocalAgentModels"],
) {
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [catalogs, setCatalogs] = React.useState<Record<string, Catalog>>({});
  // Missing means "all". An empty selection exists only in the editor.
  const [draft, setDraft] = React.useState<AllowedModels>(initial ?? {});

  // Large existing selections need the total for the collapsed summary.
  // All other catalogs are requested only when the corresponding row opens.
  React.useEffect(() => {
    for (const { id } of agents) {
      if (disabled.has(id) || catalogs[id] !== undefined) continue;
      if (id !== expanded && (draft[id]?.length ?? 0) <= 2) continue;
      const store = (value: Catalog) => setCatalogs(prev => ({ ...prev, [id]: value }));
      store("loading");
      void load(id).then(store, () => store("failed"));
    }
  }, [agents, catalogs, disabled, draft, expanded, load]);

  function toggle(id: string) {
    setExpanded(expanded === id ? null : id);
    if (catalogs[id] === "failed") {
      const next = { ...catalogs };
      delete next[id];
      setCatalogs(next);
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
    // A catalog shrinking must not turn a saved restriction into unrestricted access.
    if (initial?.[id] === ids) allowedModels[id] = ids;
    else if (visible.length !== available?.size) allowedModels[id] = visible;
  }
  return { expanded, toggle, select, selected, catalogs, invalid, allowedModels };
}

export function memberModelSummary(labels: Labels, ids?: string[], models?: Catalog) {
  if (!ids) return labels.all;
  if (ids.length > 0 && ids.length <= 2) {
    const names = ids.map(id => Array.isArray(models)
      ? models.find(model => model.id === id)?.name ?? id : id);
    return labels.only.replace("{names}", names.join(", "));
  }
  const count = Array.isArray(models) && models.length
    ? labels.total.replace("{total}", String(models.length))
    : labels.count;
  return count.replace("{count}", String(ids.length));
}

export function MemberModelPicker({
  agentId, catalog, selected, onSelect, labels, busy,
}: {
  agentId: string;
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
  const query = search.trim().toLowerCase();
  const matches = catalog.filter(({ name, id }) =>
    name.toLowerCase().includes(query) || id.toLowerCase().includes(query),
  );
  return (
    <>
      <div className="ar-model-toolbar">
        <SegmentedControl
          id={`ar-model-mode-${agentId}`}
          label={agentId}
          value={selected ? "custom" : "all"}
          options={[{ value: "all", label: labels.all }, { value: "custom", label: labels.custom }]}
          onChange={mode => {
            setSearch("");
            onSelect(mode === "all" ? undefined : catalog.slice(0, 2).map(model => model.id));
          }}
          disabled={busy}
        />
        {selected && (
          <span>
            <button type="button" disabled={busy} onClick={() => onSelect(catalog.map(m => m.id))}>
              {labels.selectAll}
            </button>
            {" · "}
            <button type="button" disabled={busy} onClick={() => onSelect([])}>{labels.clear}</button>
          </span>
        )}
      </div>
      {!selected ? (
        <div className="ar-model-note">{labels.allHint.replace("{total}", String(catalog.length))}</div>
      ) : (
        <>
          {catalog.length > 6 && (
            <Input type="search" value={search} placeholder={labels.search} aria-label={labels.search}
              onChange={e => setSearch(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }} />
          )}
          <div className="ar-model-options">
            {matches.map(model => (
              <label key={model.id}>
                <input type="checkbox" value={model.id} disabled={busy}
                  checked={selected.includes(model.id)}
                  onChange={e => onSelect(e.target.checked
                    ? [...selected, model.id] : selected.filter(id => id !== model.id))} />
                <span>{model.name}</span>
                <code>{model.id}</code>
              </label>
            ))}
            {!matches.length && <div className="ar-model-note">{labels.noMatches}</div>}
          </div>
        </>
      )}
    </>
  );
}
