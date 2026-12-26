import React from 'react';
import { MemoryAccess } from 'librechat-data-provider';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useForm, useWatch, Controller, FormProvider } from 'react-hook-form';
import type { UseMutationResult, QueryObserverResult } from '@tanstack/react-query';
import type { Agent, AgentCreateParams } from 'librechat-data-provider';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import AgentSelect from '../AgentSelect';

const mockListAgents = jest.fn<{ data: { id: string; name: string }[] }, unknown[]>(() => ({
  data: [],
}));

jest.mock('~/data-provider', () => ({
  useListAgentsQuery: (...args: unknown[]) => mockListAgents(...args),
  useGetStartupConfig: () => ({ data: undefined }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAgentDefaultPermissionLevel: () => 1,
}));

jest.mock('@librechat/client', () => {
  const { createMorphIconMock } = jest.requireActual('~/../test/mockMorphIcon');
  const { UserRound, UserRoundCheck } = jest.requireActual('lucide');
  return {
    ControlCombobox: ({
      searchActions,
      items,
    }: {
      searchActions?: React.ReactNode;
      items: { label: string; value: string }[];
    }) => (
      <div data-testid="agent-select-combobox">
        {searchActions}
        {items.map((item) => (
          <span key={item.value}>{item.label}</span>
        ))}
      </div>
    ),
    Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
      <button {...props}>{children}</button>
    ),
    MorphIcon: createMorphIconMock([
      [UserRound, 'user-round'],
      [UserRoundCheck, 'user-round-check'],
    ]),
    TooltipAnchor: ({ render }: { render: React.ReactNode }) => render,
  };
});

/**
 * Renders `AgentSelect` with an already-successful `agentQuery`, which drives its
 * `resetAgentForm` load effect the same way selecting an agent (or a background
 * refetch) does. `resetAgentForm` is a closure, not exported, so this is the
 * narrowest seam that observes its instructions-source/instructions-prompt mapping.
 */
function Harness({
  agent,
  onMethods,
  formReady,
  defaultValues,
  selectedAgentId = null,
  showInstructions = false,
}: {
  selectedAgentId?: string | null;
  agent: Agent;
  onMethods: (methods: UseFormReturn<AgentForm>) => void;
  formReady?: boolean;
  defaultValues?: Partial<AgentForm>;
  showInstructions?: boolean;
}) {
  const methods = useForm<AgentForm>({ defaultValues });
  const id = useWatch({ control: methods.control, name: 'id' });
  onMethods(methods);

  return (
    <FormProvider {...methods}>
      <AgentSelect
        agentQuery={{ data: agent, isSuccess: true } as unknown as QueryObserverResult<Agent>}
        /** Form-reset tests leave this null to avoid scheduling selection from an empty list. */
        selectedAgentId={selectedAgentId}
        setCurrentAgentId={jest.fn()}
        createMutation={
          { reset: jest.fn() } as unknown as UseMutationResult<Agent, Error, AgentCreateParams>
        }
        defaultStatefulCodeEnvironment="user"
        formReady={formReady}
      />
      {showInstructions && id === agent.id && (
        <Controller
          name="instructions"
          control={methods.control}
          render={({ field }) => (
            <textarea {...field} value={field.value ?? ''} aria-label="Instructions" />
          )}
        />
      )}
    </FormProvider>
  );
}

const createAgent = (overrides: Partial<Agent> = {}): Agent =>
  ({
    id: 'agent_1',
    name: 'Agent',
    provider: 'openai',
    model: 'gpt-4',
    ...overrides,
  }) as Agent;

describe('AgentSelect resetAgentForm', () => {
  it('maps a linked agent to Prompt mode with the link copied verbatim', async () => {
    const link = {
      source: 'native' as const,
      groupId: 'group_1',
      selection: { type: 'production' as const },
    };
    let methods: UseFormReturn<AgentForm> | undefined;

    render(
      <Harness
        agent={createAgent({ instructionsPrompt: link })}
        onMethods={(m) => (methods = m)}
      />,
    );

    await waitFor(() => expect(methods?.getValues('instructionsSource')).toBe('prompt'));
    expect(methods?.getValues('instructionsPrompt')).toEqual(link);
  });

  it('maps a restricted stub to Prompt mode with the stub preserved', async () => {
    const stub = { source: 'native' as const, restricted: true as const };
    let methods: UseFormReturn<AgentForm> | undefined;

    render(
      <Harness
        agent={createAgent({ instructionsPrompt: stub })}
        onMethods={(m) => (methods = m)}
      />,
    );

    await waitFor(() => expect(methods?.getValues('instructionsSource')).toBe('prompt'));
    expect(methods?.getValues('instructionsPrompt')).toEqual(stub);
  });

  it.each([true, undefined])("loads the agent's text-only switch as %s", async (textOnly) => {
    let methods: UseFormReturn<AgentForm> | undefined;

    render(
      <Harness
        agent={createAgent({ text_only: textOnly })}
        defaultValues={{ text_only: true }}
        onMethods={(m) => (methods = m)}
      />,
    );

    await waitFor(() => expect(methods?.getValues('id')).toBe('agent_1'));
    expect(methods?.getValues('text_only')).toBe(textOnly);
  });

  it.each([false, undefined])('loads what callers may change as %s', async (allowed) => {
    let methods: UseFormReturn<AgentForm> | undefined;
    const other = { allow_parameter_overrides: true, allow_caller_instructions: true };
    const switches = { allow_parameter_overrides: allowed, allow_caller_instructions: allowed };

    render(
      <Harness
        agent={createAgent(switches)}
        defaultValues={other}
        onMethods={(m) => (methods = m)}
      />,
    );

    await waitFor(() => expect(methods?.getValues('id')).toBe('agent_1'));
    expect(methods?.getValues('allow_parameter_overrides')).toBe(allowed);
    expect(methods?.getValues('allow_caller_instructions')).toBe(allowed);
  });

  it.each([undefined, null, MemoryAccess.read])(
    'does not carry "never" over to an agent with the memory choice %s',
    async (access) => {
      let methods: UseFormReturn<AgentForm> | undefined;

      render(
        <Harness
          agent={createAgent({ memory_access: access })}
          defaultValues={{ memory_access: MemoryAccess.none }}
          onMethods={(m) => (methods = m)}
        />,
      );

      await waitFor(() => expect(methods?.getValues('id')).toBe('agent_1'));
      expect(methods?.getValues('memory_access') ?? undefined).toBe(access ?? undefined);
    },
  );

  it('maps an agent with no link to Inline mode with a null prompt', async () => {
    let methods: UseFormReturn<AgentForm> | undefined;

    render(
      <Harness
        agent={createAgent({ instructionsPrompt: null })}
        onMethods={(m) => (methods = m)}
      />,
    );

    await waitFor(() => expect(methods?.getValues('instructionsSource')).toBe('inline'));
    expect(methods?.getValues('instructionsPrompt')).toBeNull();
  });

  it('hydrates the editor only after the expanded response arrives', async () => {
    let methods: UseFormReturn<AgentForm> | undefined;
    const onMethods = (value: UseFormReturn<AgentForm>) => (methods = value);
    const { rerender } = render(
      <Harness agent={createAgent()} formReady={false} onMethods={onMethods} showInstructions />,
    );

    expect(methods?.getValues('name')).toBeUndefined();
    expect(screen.queryByRole('textbox', { name: 'Instructions' })).toBeNull();

    rerender(
      <Harness
        agent={createAgent({ instructions: 'Saved instructions', tools: ['mock_tool'] })}
        onMethods={onMethods}
        showInstructions
      />,
    );

    expect(await screen.findByRole('textbox', { name: 'Instructions' })).toHaveValue(
      'Saved instructions',
    );
    expect(methods?.getValues('tools')).toEqual(['mock_tool']);
  });

  it('hydrates watched fields when the editor remounts with cached expanded data', async () => {
    render(
      <Harness
        agent={createAgent({ instructions: 'Restored instructions' })}
        defaultValues={{ id: '', instructions: '' }}
        onMethods={() => undefined}
        showInstructions
      />,
    );

    expect(await screen.findByRole('textbox', { name: 'Instructions' })).toHaveValue(
      'Restored instructions',
    );
  });

  it('clears both stand-in model and provider for a remote agent that never chose a model', async () => {
    let methods: UseFormReturn<AgentForm> | undefined;

    render(
      <Harness
        agent={createAgent({
          provider: 'Fake Local LLM',
          model: 'a2a-alpha',
          sdk_runtime: { id: 'a2a-alpha', protocolVersion: 1 },
        })}
        onMethods={(m) => (methods = m)}
      />,
    );

    await waitFor(() => expect(methods?.getValues('sdk_runtime')?.id).toBe('a2a-alpha'));
    expect(methods?.getValues('model')).toBe('');
    expect(methods?.getValues('provider')).toBe('');
  });

  it('keeps a real stored model and provider on a remote agent', async () => {
    let methods: UseFormReturn<AgentForm> | undefined;

    render(
      <Harness
        agent={createAgent({
          provider: 'openai',
          model: 'gpt-4o',
          sdk_runtime: { id: 'a2a-alpha', protocolVersion: 1 },
        })}
        onMethods={(m) => (methods = m)}
      />,
    );

    await waitFor(() => expect(methods?.getValues('sdk_runtime')?.id).toBe('a2a-alpha'));
    expect(methods?.getValues('model')).toBe('gpt-4o');
    expect(methods?.getValues('provider')).toEqual({ label: 'openai', value: 'openai' });
  });
});

describe('AgentSelect ownership filter', () => {
  it('renders an icon-only quiet filter with an accessible name', () => {
    render(<Harness agent={createAgent()} onMethods={() => undefined} />);
    const toggle = screen.getByRole('button', { name: 'com_agents_my_agents' });
    expect(toggle.textContent).toBe('');
    expect(toggle).toHaveAttribute('variant', 'quiet');
  });

  it('changes the icon when ownership filtering is active', () => {
    render(<Harness agent={createAgent()} onMethods={() => undefined} />);
    const toggle = screen.getByRole('button', { name: 'com_agents_my_agents' });
    fireEvent.click(toggle);
    expect(toggle.querySelector('[data-icon="user-round-check"]')).toBeInTheDocument();
  });

  it('defaults to the original query and an unpressed filter', () => {
    render(<Harness agent={createAgent()} onMethods={() => undefined} />);
    expect(mockListAgents).toHaveBeenLastCalledWith({ requiredPermission: 1 }, expect.any(Object));
    expect(screen.getByRole('button', { name: 'com_agents_my_agents' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('requests only authored agents when the filter is enabled', () => {
    render(<Harness agent={createAgent()} onMethods={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_my_agents' }));
    expect(mockListAgents).toHaveBeenLastCalledWith(
      { requiredPermission: 1, mine: 1 },
      expect.any(Object),
    );
  });

  it('restores the original query when the filter is disabled', () => {
    render(<Harness agent={createAgent()} onMethods={() => undefined} />);
    const toggle = screen.getByRole('button', { name: 'com_agents_my_agents' });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(mockListAgents).toHaveBeenLastCalledWith({ requiredPermission: 1 }, expect.any(Object));
  });

  it('keeps the current agent available when absent from the filtered list', () => {
    render(
      <Harness
        selectedAgentId="agent_1"
        agent={createAgent({ name: 'Shared agent' })}
        onMethods={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_my_agents' }));
    expect(screen.getByText('Shared agent')).toBeInTheDocument();
  });
});

describe('AgentSelect routed selection', () => {
  /** One stable query, as the real one is, so the form resets once. */
  const routedQuery = {
    data: createAgent({ id: 'agent_1' }),
    isSuccess: true,
  } as unknown as QueryObserverResult<Agent>;

  function Routed({
    routed,
    setCurrentAgentId,
  }: {
    routed: boolean;
    setCurrentAgentId: jest.Mock;
  }) {
    const methods = useForm<AgentForm>();
    return (
      <FormProvider {...methods}>
        <AgentSelect
          agentQuery={routedQuery}
          selectedAgentId="agent_view_only"
          setCurrentAgentId={setCurrentAgentId}
          createMutation={
            { reset: jest.fn() } as unknown as UseMutationResult<Agent, Error, AgentCreateParams>
          }
          defaultStatefulCodeEnvironment="user"
          routed={routed}
        />
      </FormProvider>
    );
  }

  it('keeps a routed agent the viewer can only see instead of falling back to a new one', async () => {
    const setCurrentAgentId = jest.fn();
    render(<Routed routed={true} setCurrentAgentId={setCurrentAgentId} />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(setCurrentAgentId).not.toHaveBeenCalled();
  });

  it('still drops an agent it cannot find when the switcher itself picks', async () => {
    const setCurrentAgentId = jest.fn();
    render(<Routed routed={false} setCurrentAgentId={setCurrentAgentId} />);
    await waitFor(() => expect(setCurrentAgentId).toHaveBeenCalledWith(undefined));
  });
});
