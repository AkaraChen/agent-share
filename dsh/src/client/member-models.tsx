import * as React from "react";
import { Button, Checkbox, Modal } from "@deepseek-ai/dsh-client-ui-primitives/client";
import type { AgentRemoteRpcApi, AllowedModels, LocalAgentModel, ProbedAgentInfo } from "../shared/types.ts";
import type { LocaleBundle } from "./i18n.ts";

export function useMemberModels(api: AgentRemoteRpcApi, userId?: string) {
  const [saved, setSaved] = React.useState<AllowedModels>();
  const [draft, setDraft] = React.useState<AllowedModels>();
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    if (!userId) return;
    let active = true;
    setFailed(false);
    void api.getSharedMemberAllowedModels(userId).then(
      (value) => { if (active) setSaved(value); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [api, userId, attempt]);

  return { value: draft ?? saved, draft, setDraft, failed, retry: () => setAttempt(n => n + 1) };
}

interface ModelGroup {
  agent: ProbedAgentInfo;
  models: (LocalAgentModel & { unavailable?: boolean })[];
  selected: string[];
}

export function MemberModelPicker({ api, agents, initial, t, onClose, onConfirm }: {
  api: AgentRemoteRpcApi;
  agents: ProbedAgentInfo[];
  initial: AllowedModels;
  t: LocaleBundle;
  onClose: () => void;
  onConfirm: (value: AllowedModels) => void;
}) {
  const labels = t.members.models;
  const [groups, setGroups] = React.useState<ModelGroup[]>();
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    let active = true;
    setFailed(false);
    // An explicit empty selection denies access, even after disabling and re-enabling.
    const firstUse = !initial.enabled && Object.keys(initial.models).length === 0;
    void Promise.all(agents.map(async (agent) => {
      const models = await api.listLocalAgentModels(agent.id);
      const available = new Set(models.map(model => model.id));
      const selected = firstUse ? [...available] : initial.models[agent.id] ?? [];
      // Saved IDs missing from today's catalog must still be visible and revocable.
      const unavailable = selected.filter(id => !available.has(id)).map(id => ({ id, name: id, unavailable: true }));
      return { agent, models: [...models, ...unavailable], selected };
    })).then(
      (result) => { if (active) setGroups(result); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [api, agents, initial, attempt]);

  const setSelection = (agentId: string, selected: string[]) => {
    setGroups(current => current?.map(group => group.agent.id === agentId ? { ...group, selected } : group));
  };

  const toggle = (group: ModelGroup, id: string, checked: boolean) => {
    const selected = checked ? [...group.selected, id] : group.selected.filter(item => item !== id);
    setSelection(group.agent.id, selected);
  };

  const confirm = () => {
    // The RPC replaces the whole map. Preserve agents outside this picker.
    const models = { ...initial.models };
    for (const group of groups ?? []) {
      if (group.models.length) models[group.agent.id] = group.selected;
    }
    onConfirm({ enabled: true, models });
  };

  const hasModels = groups?.some(group => group.models.length > 0);
  return (
    <Modal open title={labels.title} closeLabel={t.remote.modal.close} onClose={onClose}
      footer={<>
        <Button type="button" variant="outline" size="sm" data-testid="member-models-cancel" onClick={onClose}>
          {t.members.modal.cancel}
        </Button>
        <Button type="button" variant="primary" size="sm" data-testid="member-models-confirm" disabled={!hasModels} onClick={confirm}>
          {labels.confirm}
        </Button>
      </>}
    >
      <div data-testid="member-models-picker"
        style={{ display: "flex", flexDirection: "column", gap: "12px", fontSize: "12px", color: "var(--dsw-alias-label-secondary)" }}>
        {failed && (
          <div role="alert" style={{ color: "var(--dsw-alias-state-error-primary)" }}>
            {labels.listFailed}
            <Button type="button" variant="ghost" size="sm" onClick={() => setAttempt(n => n + 1)}>{t.binary.retry}</Button>
          </div>
        )}
        {!failed && !groups && labels.loading}
        {groups?.length === 0 && t.members.noAllowedAgents}
        {groups && groups.length > 0 && (
          <>
            {groups.some(group => !group.selected.length) && <span role="status">{labels.blocked}</span>}
            <div style={{ display: "grid", gap: "12px", overflowY: "auto", maxHeight: "min(50vh, 360px, 100vh - 264px)", overflowWrap: "anywhere" }}>
              {groups.map(group => (
                <div key={group.agent.id} role="group" aria-label={group.agent.name} className="ar-member-model-group">
                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                    <h3>{group.agent.name}</h3>
                    <span aria-live="polite">{group.selected.length} / {group.models.length}</span>
                    <div style={{ display: "flex", gap: "8px", marginInlineStart: "auto" }}>
                      <Button type="button" variant="outline" size="sm" data-testid={`member-models-all-${group.agent.id}`}
                        disabled={!group.models.length} onClick={() => setSelection(group.agent.id, group.models.map(model => model.id))}>
                        {labels.all}
                      </Button>
                      <Button type="button" variant="outline" size="sm" data-testid={`member-models-none-${group.agent.id}`}
                        disabled={!group.models.length} onClick={() => setSelection(group.agent.id, [])}>
                        {labels.none}
                      </Button>
                    </div>
                  </div>
                  {group.models.map(model => (
                    <Checkbox key={model.id} title={model.id} className="ar-member-model-option"
                      label={model.unavailable ? `${model.id} · ${labels.unavailable}` : model.name || model.id}
                      checked={group.selected.includes(model.id)} onChange={next => toggle(group, model.id, next)} />
                  ))}
                  {!group.models.length && <span>{labels.empty}</span>}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
