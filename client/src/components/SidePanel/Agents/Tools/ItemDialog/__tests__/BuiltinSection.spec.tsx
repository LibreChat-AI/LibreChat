import '@testing-library/jest-dom/extend-expect';
import { useForm, FormProvider, useWatch } from 'react-hook-form';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryScope, MemoryAccess, ArtifactModes } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { AgentForm } from '~/common';
import BuiltinSection from '../sections/BuiltinSection';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ user: {} }),
  useGetAgentsConfig: () => ({
    agentsConfig: {
      capabilities: ['stateful_code_sessions', 'schedule', 'subscribe'],
      subscribe: { maxPerChat: 5, maxDays: 14, maxPerHour: 20 },
      schedule: { maxPerChat: 3, minIntervalMinutes: 60 },
      statefulCodeSessions: {
        environments: [{ id: 'byom', name: 'My machine', type: 'attached', default: true }],
      },
    },
  }),
  useAgentCapabilities: () => ({ backgroundToolsEnabled: false }),
}));
jest.mock('~/data-provider', () => ({
  useVerifyAgentToolAuth: () => ({ data: undefined }),
  useCodeEnvironmentStatusQueries: () => [],
}));
jest.mock('~/components/Secrets/Coding', () => ({
  __esModule: true,
  default: () => <div data-testid="coding-secrets" />,
}));
jest.mock('../../../Search/Action', () => ({ __esModule: true, default: () => <div /> }));
jest.mock('../../../FileContext', () => ({ __esModule: true, default: () => <div /> }));
jest.mock('../../../FileSearch', () => ({ __esModule: true, default: () => <div /> }));
jest.mock('../../../Code/Files', () => ({ __esModule: true, default: () => <div /> }));

function ScopeProbe() {
  const value = useWatch<AgentForm>({ name: 'memory_scope' });
  const access = useWatch<AgentForm>({ name: 'memory_access' });
  const tool = useWatch<AgentForm>({ name: 'memory' as never });
  const options = useWatch<AgentForm>({ name: 'tool_options' });
  return (
    <>
      <span data-testid="tool-options">{JSON.stringify(options)}</span>
      <span data-testid="scope">{String(value)}</span>
      <span data-testid="access">{`${String(tool)} ${String(access)}`}</span>
    </>
  );
}

function renderSection(builtinId: string, defaultValues: Partial<AgentForm> = {}) {
  function Wrapper({ children }: { children: ReactNode }) {
    const methods = useForm<AgentForm>({ defaultValues: defaultValues as AgentForm });
    return (
      <FormProvider {...methods}>
        {children}
        <ScopeProbe />
      </FormProvider>
    );
  }

  return render(
    <BuiltinSection
      builtinId={builtinId as never}
      agentId="a1"
      contextFiles={[]}
      knowledgeFiles={[]}
      codeFiles={[]}
      description="com_agents_memory_info"
    />,
    { wrapper: Wrapper },
  );
}

const sharedCard = () => screen.getByRole('radio', { name: 'com_agents_memory_scope_shared' });
const agentCard = () => screen.getByRole('radio', { name: 'com_agents_memory_scope_agent' });

describe('BuiltinSection memory scope', () => {
  test.each([
    ['update', { memory: true }],
    ['read', { memory_access: MemoryAccess.read }],
    ['never', { memory_access: MemoryAccess.none }],
    ['nothing', {}],
  ])('explains memories without a promise the choice may break (%s)', (_choice, fields) => {
    renderSection('memory', fields);
    expect(screen.getByText('com_agents_memory_access_info')).toBeInTheDocument();
    expect(screen.queryByText('com_agents_memory_info')).not.toBeInTheDocument();
  });

  test('offers shared and this-agent-only memory as two described choices', () => {
    renderSection('memory', { memory: true, memory_scope: MemoryScope.user });
    expect(
      screen.getByRole('radiogroup', { name: 'com_agents_memory_scope_title' }),
    ).toBeInTheDocument();
    expect(sharedCard()).toBeChecked();
    expect(agentCard()).not.toBeChecked();
    expect(agentCard()).toHaveAccessibleDescription('com_agents_memory_scope_info');
    expect(sharedCard()).toHaveAccessibleDescription('com_agents_memory_scope_shared_info');
  });

  test('defaults to shared memory when the agent has no saved scope', () => {
    renderSection('memory', { memory: true });
    expect(sharedCard()).toBeChecked();
  });

  test('shows this-agent-only for an agent already partitioned to its own memories', () => {
    renderSection('memory', { memory: true, memory_scope: MemoryScope.agent });
    expect(agentCard()).toBeChecked();
    expect(sharedCard()).not.toBeChecked();
  });

  test('choosing a card writes the scope back to the form in both directions', () => {
    renderSection('memory', { memory: true, memory_scope: MemoryScope.user });

    fireEvent.click(agentCard());
    expect(screen.getByTestId('scope')).toHaveTextContent(MemoryScope.agent);
    expect(agentCard()).toBeChecked();

    fireEvent.click(sharedCard());
    expect(screen.getByTestId('scope')).toHaveTextContent(MemoryScope.user);
    expect(sharedCard()).toBeChecked();
  });

  test('other builtins do not render the scope control', () => {
    renderSection('execute_code', { memory: true, memory_scope: MemoryScope.agent });
    expect(screen.queryByRole('radiogroup', { name: 'com_agents_memory_scope_title' })).toBeNull();
  });
});

describe('BuiltinSection memory use', () => {
  const card = (choice: string) =>
    screen.getByRole('radio', { name: `com_agents_memory_access_${choice}` });
  const place = () => screen.queryByRole('radiogroup', { name: 'com_agents_memory_scope_title' });

  test('says what holds until the owner chooses, and writes nothing by itself', () => {
    renderSection('memory', { memory: false });

    expect(screen.getByText('com_agents_memory_access_unset_info')).toBeInTheDocument();
    for (const choice of ['update', 'read', 'none']) {
      expect(card(choice)).not.toBeChecked();
    }
    expect(place()).toBeInTheDocument();
    expect(screen.getByTestId('access')).toHaveTextContent('false undefined');
  });

  test('writes the tool and the field for each choice', () => {
    renderSection('memory', { memory: false });

    fireEvent.click(card('update'));
    expect(card('update')).toBeChecked();
    expect(screen.queryByText('com_agents_memory_access_unset_info')).toBeNull();
    expect(screen.getByTestId('access')).toHaveTextContent('true read');

    fireEvent.click(card('read'));
    expect(card('read')).toBeChecked();
    expect(screen.getByTestId('access')).toHaveTextContent('false read');

    fireEvent.click(card('none'));
    expect(card('none')).toBeChecked();
    expect(screen.getByTestId('access')).toHaveTextContent('false none');
  });

  test('asks where memories are kept only while the agent uses them', () => {
    renderSection('memory', { memory: true, memory_access: MemoryAccess.none });
    expect(card('none')).toBeChecked();
    expect(place()).toBeNull();

    fireEvent.click(card('read'));
    expect(place()).toBeInTheDocument();
  });
});

describe('BuiltinSection Run Code settings', () => {
  test('exposes stateful code configuration with the Run Code tool', () => {
    renderSection('execute_code', {
      execute_code: true,
      stateful_code_sessions: true,
      stateful_code_environment: 'user',
    });

    expect(screen.getByRole('switch', { name: 'com_ui_stateful_sessions' })).toBeChecked();
    expect(screen.getByTestId('code-environment-id')).toBeInTheDocument();
    expect(screen.getByTestId('stateful-code-environment')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_agent_git_name')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_agent_git_email')).toBeInTheDocument();
  });
});

describe('BuiltinSection artifacts mode docs link', () => {
  const docsLink = () => screen.queryByRole('link', { name: 'com_ui_artifacts_mode_custom_docs' });

  test('links Custom mode to the custom instructions docs in a new tab', () => {
    renderSection('artifacts', { artifacts: ArtifactModes.CUSTOM });

    const link = docsLink();
    expect(link).toHaveAttribute(
      'href',
      'https://www.librechat.ai/docs/features/artifacts#custom-instructions',
    );
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveTextContent('com_ui_learn_more');
    expect(screen.getByText(/com_ui_artifacts_mode_custom_info/)).toContainElement(link);
  });

  test.each([ArtifactModes.DEFAULT, ArtifactModes.SHADCNUI])(
    'shows no docs link for the %s mode',
    (mode) => {
      renderSection('artifacts', { artifacts: mode });
      expect(docsLink()).toBeNull();
    },
  );

  test('shows the link after switching to Custom', () => {
    renderSection('artifacts', { artifacts: ArtifactModes.DEFAULT });
    expect(docsLink()).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: 'com_ui_artifacts_mode_custom' }));
    expect(docsLink()).toBeInTheDocument();
  });
});

describe('BuiltinSection schedule limits', () => {
  const field = (name: string) => screen.getByLabelText(`com_agents_automation_${name}`);
  const options = () => JSON.parse(screen.getByTestId('tool-options').textContent || 'null');

  test("shows the administrator's limits where the agent has none", () => {
    renderSection('schedule');
    expect(field('max_per_chat')).toHaveAttribute('placeholder', '3');
    expect(field('min_interval')).toHaveAttribute('placeholder', '60');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('keeps the limits beside what else the options hold', () => {
    const other = { calculator: { defer_loading: true } };
    renderSection('schedule', {
      tool_options: {
        ...other,
        schedule: { defer_loading: false, limits: { minIntervalMinutes: 90 } },
      },
    });
    fireEvent.change(field('max_per_chat'), { target: { value: '2' } });
    expect(options()).toEqual({
      ...other,
      schedule: { defer_loading: false, limits: { minIntervalMinutes: 90, maxPerChat: 2 } },
    });
    fireEvent.change(field('max_per_chat'), { target: { value: '' } });
    fireEvent.change(field('min_interval'), { target: { value: '' } });
    expect(options()).toEqual({ ...other, schedule: { defer_loading: false } });
  });

  test('leaves nothing behind once every field is empty', () => {
    renderSection('schedule', { tool_options: { schedule: { limits: { maxPerChat: 2 } } } });
    fireEvent.change(field('max_per_chat'), { target: { value: '' } });
    expect(options()).toEqual({});
  });

  test.each([
    ['max_per_chat', '9', 'com_agents_automation_looser'],
    ['min_interval', '5', 'com_agents_automation_looser'],
    ['max_per_chat', '0', 'com_agents_automation_invalid'],
  ])('says why %s may not be %s', (name, value, message) => {
    renderSection('schedule');
    fireEvent.change(field(name), { target: { value } });
    expect(field(name)).toBeInvalid();
    expect(field(name)).toHaveAccessibleDescription(message);
  });
});

describe('BuiltinSection subscription limits', () => {
  const field = (name: string) => screen.getByLabelText(`com_agents_automation_${name}`);

  test("shows the administrator's limits and keeps the agent's own apart from schedules", () => {
    renderSection('subscribe', { tool_options: { schedule: { limits: { maxPerChat: 2 } } } });
    expect(field('max_followed')).toHaveAttribute('placeholder', '5');
    expect(field('max_days')).toHaveAttribute('placeholder', '14');
    expect(field('max_per_hour')).toHaveAttribute('placeholder', '20');
    fireEvent.change(field('max_days'), { target: { value: '3' } });
    expect(JSON.parse(screen.getByTestId('tool-options').textContent || 'null')).toEqual({
      schedule: { limits: { maxPerChat: 2 } },
      subscribe: { limits: { maxDays: 3 } },
    });
    fireEvent.change(field('max_per_hour'), { target: { value: '21' } });
    expect(field('max_per_hour')).toHaveAccessibleDescription('com_agents_automation_looser');
  });
});
