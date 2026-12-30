import { useCallback, useMemo } from 'react';
import { LocalStorageKeys } from 'librechat-data-provider';
import { useWatch, useFormContext } from 'react-hook-form';
import type { AgentForm, AgentModelPanelProps } from '~/common';
import { ModelSelectorHostProvider } from '~/components/Chat/Menus/Endpoints/ModelSelectorChatContext';
import { ModelSelectorProvider } from '~/components/Chat/Menus/Endpoints/ModelSelectorContext';
import { ModelSelectorContent } from '~/components/Chat/Menus/Endpoints/ModelSelector';
import { canWriteAccountStorage } from '~/utils/storageOwner';
import useModelParameters from './useModelParameters';
import { useAgentPanelContext } from '~/Providers';
import { useLocalize } from '~/hooks';

/**
 * The agent's provider and model, picked with the selector the chat header uses: the same
 * endpoint list, model submenus, search and icons. Here it reads and writes the agent form
 * in place of a conversation, and lists only what an agent can run on.
 */
export default function ModelSelect({
  providers,
  id = 'provider',
  invalid,
  describedBy,
  labelledBy,
  popoverClassName,
  select,
}: {
  /** The endpoints an agent may use, as the panel resolves them. */
  providers: AgentModelPanelProps['providers'];
  id?: string;
  invalid?: boolean;
  describedBy?: string;
  /** The id of the visible label, which then names the field along with its value. */
  labelledBy?: string;
  /** Extra classes for the selector's popovers, for a host that needs them set apart. */
  popoverClassName?: string;
  /** Draws the field as the form's other selects. */
  select?: boolean;
}) {
  const localize = useLocalize();
  const requiredId = `${id}-required`;
  const { control, setValue } = useFormContext<AgentForm>();
  const { startupConfig } = useAgentPanelContext();
  const provider = useWatch({ control, name: 'provider' });
  const model = useWatch({ control, name: 'model' });
  const current = String(typeof provider === 'string' ? provider : (provider?.value ?? ''));

  /** The model is chosen here, so the parameters it no longer accepts are dropped here
   *  too, whether or not the parameters view is ever opened. */
  useModelParameters();

  const only = useMemo(
    () =>
      providers.flatMap((option) =>
        option.value == null || option.value === '' ? [] : [String(option.value)],
      ),
    [providers],
  );

  const onSelectModel = useCallback(
    (endpoint: string, next: string) => {
      if (endpoint !== current) {
        setValue('provider', endpoint, { shouldDirty: true, shouldValidate: true });
      }
      setValue('model', next, { shouldDirty: true, shouldValidate: true });
      if (canWriteAccountStorage()) {
        localStorage.setItem(LocalStorageKeys.LAST_AGENT_PROVIDER, endpoint);
        if (next) {
          localStorage.setItem(LocalStorageKeys.LAST_AGENT_MODEL, next);
        } else {
          localStorage.removeItem(LocalStorageKeys.LAST_AGENT_MODEL);
        }
      }
    },
    [current, setValue],
  );

  return (
    <ModelSelectorHostProvider
      endpoint={current}
      model={model}
      only={only}
      onSelectModel={onSelectModel}
    >
      <ModelSelectorProvider startupConfig={startupConfig ?? undefined}>
        <ModelSelectorContent
          field={{
            id,
            invalid,
            describedBy: describedBy ?? requiredId,
            labelledBy,
            popoverClassName,
            select,
          }}
        />
        {/* The trigger is a button, which cannot carry `aria-required`, so its description says
            it, until an error that says as much takes its place. */}
        <span id={requiredId} hidden>
          {localize('com_ui_required')}
        </span>
      </ModelSelectorProvider>
    </ModelSelectorHostProvider>
  );
}
