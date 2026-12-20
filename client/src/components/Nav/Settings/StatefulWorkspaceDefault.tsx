import { useEffect, useState } from 'react';
import { Dropdown, Spinner, useToastContext } from '@librechat/client';
import {
  STATEFUL_CODE_ENVIRONMENTS,
  resolveAllowedStatefulCodeEnvironments,
  resolveStatefulCodeEnvironment,
} from 'librechat-data-provider';
import type { StatefulCodeEnvironment } from 'librechat-data-provider';
import { useGetUserQuery, useUpdateUserPreferencesMutation } from '~/data-provider';
import { useGetAgentsConfig, useLocalize } from '~/hooks';
import Row from './Row';

const FALLBACK_ENVIRONMENT: StatefulCodeEnvironment = 'user';
const ENVIRONMENT_LABELS = {
  user: 'com_ui_stateful_code_environment_user',
  'agent-user': 'com_ui_stateful_code_environment_agent_user',
  conversation: 'com_ui_stateful_code_environment_conversation',
} as const;

export default function StatefulWorkspaceDefault() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { data: user } = useGetUserQuery();
  const { agentsConfig } = useGetAgentsConfig();
  const configuredEnvironments = agentsConfig?.statefulCodeSessions?.allowedEnvironments;
  const allowedEnvironments = resolveAllowedStatefulCodeEnvironments(configuredEnvironments);
  const savedPreference = user?.personalization?.statefulCodeEnvironment;
  const savedEnvironment =
    savedPreference ??
    resolveStatefulCodeEnvironment(FALLBACK_ENVIRONMENT, configuredEnvironments) ??
    FALLBACK_ENVIRONMENT;
  const [environment, setEnvironment] = useState<StatefulCodeEnvironment>(savedEnvironment);

  useEffect(() => {
    setEnvironment(savedEnvironment);
  }, [savedEnvironment]);

  const mutation = useUpdateUserPreferencesMutation({
    onSuccess: () =>
      showToast({ message: localize('com_ui_preferences_updated'), status: 'success' }),
    onError: () => {
      setEnvironment(savedEnvironment);
      showToast({ message: localize('com_ui_error_updating_preferences'), status: 'error' });
    },
  });

  const handleChange = (value: string) => {
    const statefulCodeEnvironment = value as StatefulCodeEnvironment;
    if (!allowedEnvironments.includes(statefulCodeEnvironment)) {
      return;
    }
    setEnvironment(statefulCodeEnvironment);
    mutation.mutate({ statefulCodeEnvironment });
  };

  const options = STATEFUL_CODE_ENVIRONMENTS.filter(
    (candidate) => allowedEnvironments.includes(candidate) || candidate === savedEnvironment,
  ).map((candidate) => ({
    value: candidate,
    label: localize(ENVIRONMENT_LABELS[candidate]),
    disabled: !allowedEnvironments.includes(candidate),
  }));

  return (
    <Row
      id="default-stateful-workspace-label"
      badge={
        <span className="size-4 shrink-0">
          {mutation.isLoading && <Spinner className="size-4" />}
        </span>
      }
      label={localize('com_ui_default_stateful_workspace')}
      info={localize('com_ui_default_stateful_workspace_description')}
    >
      <span id="default-stateful-workspace-description" className="sr-only">
        {localize('com_ui_default_stateful_workspace_description')}
      </span>
      <Dropdown
        value={environment}
        options={options}
        onChange={handleChange}
        disabled={mutation.isLoading}
        testId="default-stateful-workspace"
        aria-labelledby="default-stateful-workspace-label"
        aria-describedby="default-stateful-workspace-description"
        minWidth="18rem"
      />
    </Row>
  );
}
