import type {
  FiltersConfig,
  MessageFilterConfig,
  MessageFilterPiiConfig,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  ModelBoundChatModelCallback,
  ModelBoundProviderContentInput,
} from '~/middleware/modelBoundContent';
import type { TerminalRunErrorObserver } from './failures/terminal';
import type { ModelErrorTrackerCallback } from './failures/tracker';
import type { TextPolicy } from '~/protection/private/redact';
import { createModelBoundChatModelCallback } from '~/middleware/modelBoundContent';

/** The deployment's message filter. Its schema was checked when the config loaded, which the
 *  type of the app's config does not say. */
export function getMessageFilterPii(
  appConfig: Pick<AppConfig, 'messageFilter'> | undefined,
): MessageFilterPiiConfig | undefined {
  return appConfig?.messageFilter?.pii as MessageFilterPiiConfig | undefined;
}

/** What the deployment's filters say about text that a run is given. */
export const readTextPolicy = (
  config: Pick<AppConfig, 'filters' | 'messageFilter'> | undefined,
): TextPolicy => ({ filters: config?.filters, legacyPii: getMessageFilterPii(config) });

/** Shares native model-input policy and terminal error tracking across API callers. */
export function createApiModelCallbacks({
  appConfig,
  terminalRunError,
  onTraversalFailure,
  storedMessages,
  resolvedFiles,
  onAllowed,
}: Pick<
  ModelBoundProviderContentInput,
  'onTraversalFailure' | 'storedMessages' | 'resolvedFiles'
> & {
  appConfig?: { filters?: FiltersConfig; messageFilter?: MessageFilterConfig };
  terminalRunError?: Pick<TerminalRunErrorObserver, 'modelCallback'>;
  /** Told of each call that answers and that the filters let through. A summary of earlier turns
   *  is none: the filters have not seen this turn's message yet. */
  onAllowed?: () => void;
}): Array<ModelBoundChatModelCallback | ModelErrorTrackerCallback> {
  const policy = createModelBoundChatModelCallback(
    {
      onTraversalFailure,
      filters: appConfig?.filters,
      legacyPii: appConfig?.messageFilter?.pii,
      storedMessages,
      resolvedFiles,
    },
    onAllowed && {
      onContentAllowed: ({ metadata }) => {
        if (metadata?.summarization !== true) onAllowed();
      },
    },
  );
  return terminalRunError == null ? [policy] : [policy, terminalRunError.modelCallback];
}
