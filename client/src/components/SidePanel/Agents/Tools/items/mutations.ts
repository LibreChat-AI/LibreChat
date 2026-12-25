import { AgentCapabilities, ArtifactModes } from 'librechat-data-provider';
import type { AgentItem } from './types';

export type TogglePatch =
  | { type: 'builtin'; field: AgentCapabilities; value: boolean | string }
  | { type: 'subagents'; enabled: boolean }
  | { type: 'handoffs-remove' }
  | { type: 'graphs-remove' }
  | { type: 'configure' }
  | { type: 'tool-add'; id: string }
  | { type: 'tool-remove'; id: string }
  | { type: 'skill-add'; id: string }
  | { type: 'skill-remove'; id: string }
  | { type: 'mcp-add'; serverName: string }
  | { type: 'mcp-remove'; serverName: string }
  | { type: 'action-add'; actionId: string }
  | { type: 'action-remove'; actionId: string };

/**
 * Artifacts and the artifact library are two ways to do one thing, so turning one on turns the
 * other off. Returns the fields that `patch` changes besides its own.
 */
export function replaceOtherArtifacts(
  patch: TogglePatch,
  form: { artifacts?: string; tools?: string[] },
): { artifacts?: ''; tools?: string[] } {
  const library: string = AgentCapabilities.artifact_tools;
  if (patch.type === 'tool-add' && patch.id === library && form.artifacts) {
    return { artifacts: '' };
  }
  const isArtifactsOn =
    patch.type === 'builtin' && patch.field === AgentCapabilities.artifacts && patch.value !== '';
  if (isArtifactsOn && form.tools?.includes(library)) {
    return { tools: form.tools.filter((tool) => tool !== library) };
  }
  return {};
}

function builtinTogglePatch(id: string, selected: boolean): TogglePatch {
  if (id === 'subagent_graphs') {
    return selected ? { type: 'graphs-remove' } : { type: 'configure' };
  }
  if (id === 'subagents') {
    return { type: 'subagents', enabled: !selected };
  }
  if (id === 'handoffs') {
    return selected ? { type: 'handoffs-remove' } : { type: 'configure' };
  }
  if (
    id === 'ask_user_question' ||
    id === AgentCapabilities.agent_builder ||
    id === AgentCapabilities.artifact_tools ||
    id === AgentCapabilities.schedule ||
    id === AgentCapabilities.subscribe
  ) {
    // Presented as a builtin, but it has no capability field; the toggle
    // edits agent.tools exactly like a plugin.
    return selected ? { type: 'tool-remove', id } : { type: 'tool-add', id };
  }
  // Every other BuiltinId string equals its AgentCapabilities enum value, so
  // the id is already the form field name.
  const field = id as AgentCapabilities;
  if (id === 'artifacts') {
    return { type: 'builtin', field, value: selected ? '' : ArtifactModes.DEFAULT };
  }
  return { type: 'builtin', field, value: !selected };
}

export function computeToggleAction(item: AgentItem, state: { selected: boolean }): TogglePatch {
  if (item.kind === 'builtin') {
    return builtinTogglePatch(item.id, state.selected);
  }
  if (item.kind === 'tool') {
    return state.selected
      ? { type: 'tool-remove', id: item.id }
      : { type: 'tool-add', id: item.id };
  }
  if (item.kind === 'skill') {
    return state.selected
      ? { type: 'skill-remove', id: item.id }
      : { type: 'skill-add', id: item.id };
  }
  if (item.kind === 'mcp') {
    return state.selected
      ? { type: 'mcp-remove', serverName: item.id }
      : { type: 'mcp-add', serverName: item.id };
  }
  return state.selected
    ? { type: 'action-remove', actionId: item.id }
    : { type: 'action-add', actionId: item.id };
}
