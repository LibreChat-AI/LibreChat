import React, { useState, useMemo } from 'react';
import { Waypoints, ChevronDown } from 'lucide-react';
import { Button, ErrorCard, Label, Input, Textarea } from '@librechat/client';
import type { ControllerRenderProps } from 'react-hook-form';
import type { GraphEdge } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import {
  AgentRow,
  agentIcon,
  AddAgentSelect,
  AgentSelectInline,
  useSelectableAgents,
} from './AgentList';
import { useQueryFailure, retryAction } from '~/hooks/useLoadFailure';
import { isHandoffEdge } from '../Tools/items/orchestration';
import { useModelSpecHandoffsQuery } from '~/data-provider';
import OrchestrationPattern from './OrchestrationPattern';
import { useLocalize } from '~/hooks';
import { CountPill } from './ui';

interface AgentHandoffsProps {
  field: ControllerRenderProps<AgentForm, 'edges'>;
  currentAgentId: string;
}

/** TODO: make configurable */
const MAX_HANDOFFS = 10;

const Connector = () => (
  <Waypoints className="text-text-tertiary mx-auto" size={14} aria-hidden="true" />
);

const getTargetAgentId = (to: string | string[]): string => (Array.isArray(to) ? to[0] : to);

const AgentHandoffs: React.FC<AgentHandoffsProps> = ({ field, currentAgentId }) => {
  const localize = useLocalize();
  const [expandedIndices, setExpandedIndices] = useState<Set<number>>(new Set());
  const edges = useMemo(() => (field.value ?? []).filter(isHandoffEdge), [field.value]);
  const setEdges = (next: GraphEdge[]) => {
    field.onChange([...(field.value ?? []).filter((edge) => !isHandoffEdge(edge)), ...next]);
  };

  const targets = useModelSpecHandoffsQuery();
  const targetsFailure = useQueryFailure(targets);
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

  const removeHandoffAt = (index: number) => {
    setEdges(edges.filter((_, i) => i !== index));
    setExpandedIndices(
      (prev) =>
        new Set(
          Array.from(prev)
            .filter((expandedIndex) => expandedIndex !== index)
            .map((expandedIndex) => (expandedIndex > index ? expandedIndex - 1 : expandedIndex)),
        ),
    );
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

  const toggleExpanded = (index: number) => {
    setExpandedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  };

  return (
    <OrchestrationPattern
      icon={<Waypoints className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />}
      title={localize('com_ui_agent_handoffs')}
      subtitle={localize('com_ui_agent_handoffs_subtitle')}
      beta
      info={
        <>
          <p className="text-text-secondary text-sm">{localize('com_ui_agent_handoff_info')}</p>
          <p className="text-text-secondary text-sm">{localize('com_ui_agent_handoff_info_2')}</p>
        </>
      }
      trailing={
        <CountPill>
          {edges.length} / {MAX_HANDOFFS}
        </CountPill>
      }
    >
      <div className="flex flex-col gap-1.5">
        {targets.isLoading && targetsFailure == null && (
          <p role="status">{localize('com_ui_loading')}</p>
        )}
        {targetsFailure && (
          <ErrorCard
            inline
            message={localize('com_ui_agent_handoff_load_error')}
            manualRetryFailed={targetsFailure.manualRetryFailed}
            action={retryAction(targetsFailure, localize('com_ui_retry'))}
          />
        )}
        {edges.map((edge, idx) => {
          const targetAgentId = getTargetAgentId(edge.to);
          const isExpanded = expandedIndices.has(idx);
          const targetName = getAgent(targetAgentId)?.name ?? localize('com_ui_agent');
          const rowOptions = rowOptionsByIndex[idx];

          return (
            <React.Fragment key={idx}>
              {idx > 0 && <Connector />}
              <div className="flex flex-col gap-1.5">
                <AgentRow
                  onRemove={() => removeHandoffAt(idx)}
                  removeLabel={localize('com_ui_agent_handoff_remove', { 0: targetName })}
                >
                  <AgentSelectInline
                    options={rowOptions}
                    selectedValue={targetAgentId}
                    onChange={(id) => updateHandoffAt(idx, id)}
                    displayValue={getAgent(targetAgentId)?.name ?? ''}
                    icon={agentIcon(getAgent(targetAgentId))}
                    ariaLabel={localize('com_ui_agent_var', { 0: localize('com_ui_select') })}
                  />
                  <Button
                    variant="quiet"
                    size="snug"
                    className="hover:bg-surface-secondary size-auto shrink-0"
                    onClick={() => toggleExpanded(idx)}
                    aria-expanded={isExpanded}
                    aria-label={localize(isExpanded ? 'com_ui_collapse' : 'com_ui_expand')}
                  >
                    <ChevronDown
                      size={16}
                      className={`transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                      aria-hidden="true"
                    />
                  </Button>
                </AgentRow>

                {isExpanded && (
                  <div className="border-border-light ms-1.5 flex flex-col gap-2.5 border-s ps-3">
                    <div>
                      <Label
                        variant="secondary"
                        htmlFor={`handoff-desc-${idx}`}
                        className="text-xs"
                      >
                        {localize('com_ui_agent_handoff_description')}
                      </Label>
                      <Input
                        id={`handoff-desc-${idx}`}
                        placeholder={localize('com_ui_agent_handoff_description_placeholder')}
                        value={edge.description || ''}
                        onChange={(e) =>
                          updateHandoffDetailsAt(idx, {
                            description: e.target.value === '' ? undefined : e.target.value,
                          })
                        }
                        className="mt-1 h-9"
                      />
                    </div>

                    <div>
                      <Label
                        variant="secondary"
                        htmlFor={`handoff-prompt-${idx}`}
                        className="text-xs"
                      >
                        {localize('com_ui_agent_handoff_prompt')}
                      </Label>
                      <Textarea
                        id={`handoff-prompt-${idx}`}
                        placeholder={localize('com_ui_agent_handoff_prompt_placeholder')}
                        value={typeof edge.prompt === 'string' ? edge.prompt : ''}
                        onChange={(e) =>
                          updateHandoffDetailsAt(idx, {
                            prompt: e.target.value === '' ? undefined : e.target.value,
                          })
                        }
                        className="mt-1 h-16 resize-none"
                      />
                    </div>

                    {edge.prompt && (
                      <div>
                        <Label
                          variant="secondary"
                          htmlFor={`handoff-promptkey-${idx}`}
                          className="text-xs"
                        >
                          {localize('com_ui_agent_handoff_prompt_key')}
                        </Label>
                        <Input
                          id={`handoff-promptkey-${idx}`}
                          placeholder={localize('com_ui_agent_handoff_prompt_key_placeholder')}
                          value={edge.promptKey || ''}
                          onChange={(e) =>
                            updateHandoffDetailsAt(idx, {
                              promptKey: e.target.value === '' ? undefined : e.target.value,
                            })
                          }
                          className="mt-1 h-9"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            </React.Fragment>
          );
        })}

        {edges.length < MAX_HANDOFFS && (
          <>
            {edges.length > 0 && <Connector />}
            <AddAgentSelect
              options={addAgentOptions}
              onSelect={addHandoff}
              placeholder={localize('com_ui_agent_handoff_add')}
              ariaLabel={localize('com_ui_agent_var', { 0: localize('com_ui_add') })}
            />
          </>
        )}

        {edges.length >= MAX_HANDOFFS && (
          <p className="text-text-tertiary pt-1 text-center text-xs italic">
            {localize('com_ui_agent_handoff_max', { 0: MAX_HANDOFFS })}
          </p>
        )}
      </div>
    </OrchestrationPattern>
  );
};

export default AgentHandoffs;
