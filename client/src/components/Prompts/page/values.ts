import { Constants } from 'librechat-data-provider';
import type { TPrompt, TPromptGroup } from 'librechat-data-provider';

export interface PromptValues {
  name: string;
  prompt: string;
  category: string;
  oneliner: string;
  command: string;
}

export const ONELINER_MAX_LENGTH = 120;
export const COMMAND_MAX_LENGTH: number = Constants.COMMANDS_MAX_LENGTH;

export const EMPTY_VALUES: PromptValues = {
  name: '',
  prompt: '',
  category: '',
  oneliner: '',
  command: '',
};

/** A command is one lowercase word, so whatever is typed is folded into that shape. */
export function normalizeCommand(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, COMMAND_MAX_LENGTH);
}

/** The form's view of a stored prompt: its group's fields and the text of one version. */
export function toValues(group: TPromptGroup, version?: Pick<TPrompt, 'prompt'>): PromptValues {
  return {
    name: group.name,
    prompt: version?.prompt ?? '',
    category: group.category ?? '',
    oneliner: group.oneliner ?? '',
    command: group.command ?? '',
  };
}

export type GroupChanges = Partial<
  Pick<PromptValues, 'name' | 'category' | 'oneliner' | 'command'>
>;

/** The group fields the form changed. The text is a version of its own and is not here. */
export function groupChanges(values: PromptValues, group: TPromptGroup): GroupChanges {
  const stored = toValues(group);
  const changes: GroupChanges = {};
  if (values.name.trim() !== stored.name) {
    changes.name = values.name.trim();
  }
  if (values.category !== stored.category) {
    changes.category = values.category;
  }
  if (values.oneliner !== stored.oneliner) {
    changes.oneliner = values.oneliner;
  }
  if (values.command !== stored.command) {
    changes.command = values.command;
  }
  return changes;
}
