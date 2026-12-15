import React, { useId, useMemo, useState } from 'react';
import { Button, Checkbox, Input, Label, Switch, Textarea } from '@librechat/client';
import type { ControllerRenderProps } from 'react-hook-form';
import type { GraphEdge } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import { agentIcon, AddAgentSelect, AgentSelectInline, useSelectableAgents } from './AgentList';
import { isHandoffEdge } from '../Tools/items/orchestration';
import { useModelSpecHandoffsQuery } from '~/data-provider';
import { FooterAction } from '../Tools/ItemDialog/slot';
import { Field } from '../Builder/Row';
import { useLocalize } from '~/hooks';

interface AgentHandoffsProps {
  field: ControllerRenderProps<AgentForm, 'edges'>;
  currentAgentId: string;
}

/** TODO: make configurable */
const MAX_HANDOFFS = 10;

const getTargetAgentId = (to: string | string[]): string => (Array.isArray(to) ? to[0] : to);

/** Drops one index from a set of indices and shifts the ones after it down. */
const without = (set: Set<number>, index: number) =>
  new Set([...set].filter((i) => i !== index).map((i) => (i > index ? i - 1 : i)));

const AgentHandoffs: React.FC<AgentHandoffsProps> = ({ field, currentAgentId }) => {
  const localize = useLocalize();
  const baseId = useId();
  const [marked, setMarked] = useState<Set<number>>(new Set());
  /** Handoffs whose Pass content was switched on or edited, so clearing the content keeps it on. */
  const [passing, setPassing] = useState<Set<number>>(new Set());
  const edges = useMemo(() => (field.value ?? []).filter(isHandoffEdge), [field.value]);
  const setEdges = (next: GraphEdge[]) => {
    field.onChange([...(field.value ?? []).filter((edge) => !isHandoffEdge(edge)), ...next]);
  };

  const targets = useModelSpecHandoffsQuery();
  const { options, getAgent } = useSelectableAgents({
    currentAgentId,
    additionalAgents: targets.data,
  });
  const selectedAgentIds = useMemo(
    () => new Set(edges.map((edge) => getTargetAgentId(edge.to))),
    [edges],
  );
  const addAgentOptions = useMemo(
    () =>
      options.filter(
        (option) => typeof option.value === 'string' && !selectedAgentIds.has(option.value),
      ),
    [options, selectedAgentIds],
  );
  const rowOptionsByIndex = useMemo(
    () =>
      edges.map((edge) => {
        const targetAgentId = getTargetAgentId(edge.to);
        return options.filter(
          (option) =>
            typeof option.value === 'string' &&
            (option.value === targetAgentId || !selectedAgentIds.has(option.value)),
        );
      }),
    [options, selectedAgentIds, edges],
  );

  const addHandoff = (agentId: string) => {
    if (!agentId || edges.length >= MAX_HANDOFFS || selectedAgentIds.has(agentId)) {
      return;
    }
    setEdges([...edges, { from: currentAgentId, to: agentId, edgeType: 'handoff' }]);
  };

  const removeMarked = () => {
    setEdges(edges.filter((_, i) => !marked.has(i)));
    const removed = [...marked].sort((a, b) => b - a);
    setPassing((prev) => removed.reduce(without, prev));
    setMarked(new Set());
  };

  const updateHandoffAt = (index: number, agentId: string) => {
    const isAlreadySelected = edges.some(
      (edge, edgeIndex) => edgeIndex !== index && getTargetAgentId(edge.to) === agentId,
    );
    if (isAlreadySelected) {
      return;
    }

    const updated = [...edges];
    updated[index] = { ...updated[index], to: agentId };
    setEdges(updated);
  };

  const updateHandoffDetailsAt = (index: number, updates: Partial<GraphEdge>) => {
    const updated = [...edges];
    updated[index] = { ...updated[index], ...updates };
    setEdges(updated);
  };

  const setMarkedAt = (index: number, on: boolean) =>
    setMarked((prev) => {
      const next = new Set(prev);
      if (on) {
        next.add(index);
      } else {
        next.delete(index);
      }
      return next;
    });

  /** Off clears what would be passed, so a switched-off handoff passes nothing. */
  const setPassingAt = (index: number, on: boolean) => {
    setPassing((prev) => {
      const next = new Set(prev);
      if (on) {
        next.add(index);
      } else {
        next.delete(index);
      }
      return next;
    });
    if (!on) {
      updateHandoffDetailsAt(index, { prompt: undefined, promptKey: undefined });
    }
  };

  const count = [...marked].filter((i) => i < edges.length).length;

  return (
    <section aria-label={localize('com_ui_agent_handoffs')} className="flex flex-col gap-5">
      {targets.isLoading && <p role="status">{localize('com_ui_loading')}</p>}
      {targets.isError && (
        <div role="alert">
          <p>{localize('com_ui_agent_handoff_load_error')}</p>
          <Button variant="quiet" onClick={() => void targets.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      )}
      {edges.map((edge, idx) => {
        const targetAgentId = getTargetAgentId(edge.to);
        const target = getAgent(targetAgentId);
        const targetName = target?.name ?? localize('com_ui_agent');
        const id = `${baseId}-${idx}`;
        const passes = (typeof edge.prompt === 'string' && edge.prompt !== '') || passing.has(idx);

        return (
          <div key={idx} className="flex flex-col gap-3">
            <div className="flex items-center gap-3">
              <Checkbox
                id={`${id}-mark`}
                checked={marked.has(idx)}
                onCheckedChange={(value) => setMarkedAt(idx, value === true)}
                aria-label={localize('com_ui_agent_handoff_remove', { 0: targetName })}
              />
              <Label htmlFor={`${id}-mark`} className="min-w-0">
                <span className="text-text-secondary text-2xs block truncate font-medium tracking-wide uppercase">
                  {targetName}
                </span>
              </Label>
            </div>
            <Field label={localize('com_ui_agent')} id={`${id}-agent`}>
              <AgentSelectInline
                options={rowOptionsByIndex[idx]}
                selectedValue={targetAgentId}
                onChange={(agentId) => updateHandoffAt(idx, agentId)}
                displayValue={target?.name ?? ''}
                icon={agentIcon(target)}
                ariaLabel={localize('com_ui_agent_var', { 0: localize('com_ui_select') })}
              />
            </Field>
            <Field label={localize('com_ui_agent_handoff_when')} htmlFor={`${id}-when`}>
              <Input
                id={`${id}-when`}
                placeholder={localize('com_ui_agent_handoff_description_placeholder')}
                value={edge.description || ''}
                onChange={(e) =>
                  updateHandoffDetailsAt(idx, {
                    description: e.target.value === '' ? undefined : e.target.value,
                  })
                }
                className="h-9"
              />
            </Field>
            <Field label={localize('com_ui_agent_handoff_pass')} htmlFor={`${id}-pass`}>
              <Switch
                id={`${id}-pass`}
                aria-label={localize('com_ui_agent_handoff_pass')}
                className="ms-auto"
                checked={passes}
                onCheckedChange={(on) => setPassingAt(idx, on)}
              />
            </Field>
            {passes && (
              <>
                <Textarea
                  id={`${id}-prompt`}
                  aria-label={localize('com_ui_agent_handoff_prompt')}
                  placeholder={localize('com_ui_agent_handoff_prompt_placeholder')}
                  value={typeof edge.prompt === 'string' ? edge.prompt : ''}
                  onChange={(e) => {
                    if (!passing.has(idx)) {
                      setPassingAt(idx, true);
                    }
                    updateHandoffDetailsAt(idx, {
                      prompt: e.target.value === '' ? undefined : e.target.value,
                    });
                  }}
                  className="h-16 resize-none"
                />
                <Field label={localize('com_ui_agent_handoff_param')} htmlFor={`${id}-key`}>
                  <Input
                    id={`${id}-key`}
                    placeholder="instructions"
                    value={edge.promptKey || ''}
                    onChange={(e) =>
                      updateHandoffDetailsAt(idx, {
                        promptKey: e.target.value === '' ? undefined : e.target.value,
                      })
                    }
                    className="h-9"
                  />
                </Field>
              </>
            )}
          </div>
        );
      })}

      {edges.length < MAX_HANDOFFS ? (
        <AddAgentSelect
          options={addAgentOptions}
          onSelect={addHandoff}
          placeholder={localize('com_ui_agent_handoff_add')}
          ariaLabel={localize('com_ui_agent_var', { 0: localize('com_ui_add') })}
        />
      ) : (
        <p className="text-text-tertiary text-center text-xs">
          {localize('com_ui_agent_handoff_max', { 0: MAX_HANDOFFS })}
        </p>
      )}

      {count > 0 && (
        <FooterAction>
          <Button type="button" variant="outline" onClick={removeMarked}>
            {localize('com_ui_agent_handoffs_remove', { count })}
          </Button>
        </FooterAction>
      )}
    </section>
  );
};

export default AgentHandoffs;
