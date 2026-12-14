import { useCallback } from 'react';
import { useFormContext } from 'react-hook-form';
import { AgentCapabilities, removeCodeExecutionCaller } from 'librechat-data-provider';
import type { TogglePatch } from './items/mutations';
import type { AgentForm } from '~/common';
import { setSubagentsEnabled, removeHandoffs } from './items/orchestration';
import { replaceOtherArtifacts } from './items/mutations';
import { useUninstallToolCredentials } from './hooks';
import { useAgentPanelContext } from '~/Providers';

/**
 * Applies the part of a toggle that only writes the agent form: capability flags, the
 * orchestration switches, and plain tool or skill ids. Returns false for a patch that needs
 * its caller (a dialog to open, a removal to confirm, a server to resolve), so every surface
 * that toggles an item writes the form the same way.
 */
export function useApplyToggle(): (patch: TogglePatch) => boolean {
  const { getValues, setValue } = useFormContext<AgentForm>();
  const { agentsConfig } = useAgentPanelContext();
  const uninstallToolCredentials = useUninstallToolCredentials();
  const capabilities = agentsConfig?.capabilities;
  return useCallback(
    (patch: TogglePatch) => {
      const replaced = replaceOtherArtifacts(patch, {
        artifacts: getValues('artifacts'),
        tools: getValues('tools'),
      });
      if (replaced.artifacts != null) {
        setValue(AgentCapabilities.artifacts, replaced.artifacts, { shouldDirty: true });
      }
      if (replaced.tools) {
        setValue('tools', replaced.tools, { shouldDirty: true });
      }
      switch (patch.type) {
        case 'subagents':
          setValue(
            'subagents',
            setSubagentsEnabled(getValues('subagents'), patch.enabled, capabilities),
            { shouldDirty: true },
          );
          return true;
        case 'graphs-remove':
          setValue(
            'subagents',
            { ...getValues('subagents'), graphsEnabled: false },
            { shouldDirty: true },
          );
          return true;
        case 'handoffs-remove':
          setValue('edges', removeHandoffs(getValues('edges')), { shouldDirty: true });
          return true;
        case 'builtin':
          setValue(patch.field as keyof AgentForm, patch.value as never, { shouldDirty: true });
          if (patch.field === AgentCapabilities.execute_code && patch.value === false) {
            setValue('tool_options', removeCodeExecutionCaller(getValues('tool_options')), {
              shouldDirty: true,
            });
          }
          return true;
        case 'tool-add': {
          const current = (getValues('tools') ?? []) as string[];
          setValue('tools', Array.from(new Set([...current, patch.id])), { shouldDirty: true });
          return true;
        }
        case 'tool-remove': {
          const current = (getValues('tools') ?? []) as string[];
          setValue(
            'tools',
            current.filter((t) => t !== patch.id),
            { shouldDirty: true },
          );
          uninstallToolCredentials(patch.id);
          return true;
        }
        case 'skill-remove': {
          /** The mode is explicit, so emptying the allowlist stays in `selected` rather
           *  than silently disabling skills. */
          const current = (getValues('skills') ?? []) as string[];
          setValue(
            'skills',
            current.filter((s) => s !== patch.id),
            { shouldDirty: true },
          );
          return true;
        }
        default:
          return false;
      }
    },
    [getValues, setValue, uninstallToolCredentials, capabilities],
  );
}
