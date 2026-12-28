import { MemoryAccess } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentForm } from '~/common';

/** What an agent does with a person's memories. `update` is the memory tool; the rest is a field. */
export type MemoryChoice = 'update' | `${MemoryAccess}`;

interface MemoryFields {
  memory: boolean;
  memory_access: AgentForm['memory_access'];
}

/** The choice an agent was saved with, or `undefined` while its owner has made none. */
export function getMemoryChoice({
  memory,
  memory_access,
}: Partial<MemoryFields>): MemoryChoice | undefined {
  if (memory_access === MemoryAccess.none) return MemoryAccess.none;
  if (memory === true) return 'update';
  return memory_access ?? undefined;
}

/** `update` also stores `read`, which is what stays when the tool is taken off. */
export function getMemoryFields(choice: MemoryChoice): MemoryFields {
  return {
    memory: choice === 'update',
    memory_access: choice === MemoryAccess.none ? MemoryAccess.none : MemoryAccess.read,
  };
}

export function getMemoryLabel(choice: MemoryChoice | undefined): TranslationKeys {
  if (choice === 'update') return 'com_agents_memory_access_update';
  if (choice === MemoryAccess.read) return 'com_agents_memory_access_read';
  if (choice === MemoryAccess.none) return 'com_agents_memory_access_none';
  return 'com_agents_memory_access_unset';
}
