import { FormProvider, useForm } from 'react-hook-form';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import ModelSelect from '../ModelSelect';

jest.mock('~/hooks', () => ({
  useHasAccess: () => true,
  useGetConversation: jest.fn(),
  useNewConvo: jest.fn(),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/store', () => ({}));
jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({ startupConfig: { modelSpecs: { list: [] } } }),
}));
jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: {} }),
  useGetStartupConfig: () => ({ data: {} }),
}));
jest.mock('~/hooks/Endpoint/useModelReasoning', () => ({
  useModelReasoning: () => ({ modelReasoning: undefined }),
}));

/** The chat's selector, reduced to what a host can observe: what it is told is selected,
 *  what it may list, and a pick. Its own menu is covered by its own suite. */
jest.mock('~/components/Chat/Menus/Endpoints/ModelSelectorContext', () => ({
  ModelSelectorProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('~/components/Chat/Menus/Endpoints/ModelSelector', () => {
  const { useModelSelectorChatContext } = jest.requireActual(
    '~/components/Chat/Menus/Endpoints/ModelSelectorChatContext',
  );
  return {
    ModelSelectorContent: ({
      field,
    }: {
      field: { id: string; invalid?: boolean; describedBy?: string };
    }) => {
      const host = useModelSelectorChatContext();
      return (
        <div>
          <button
            type="button"
            id={field.id}
            data-testid="model-field-button"
            data-invalid={field.invalid || undefined}
            aria-describedby={field.describedBy}
          >
            {`${host.endpoint ?? ''}/${host.model ?? ''}`}
          </button>
          <output data-testid="listed">{(host.only ?? []).join(',')}</output>
          <button type="button" onClick={() => host.onSelectModel('anthropic', 'claude-opus')}>
            {'pick anthropic'}
          </button>
          <button type="button" onClick={() => host.onSelectModel('openai', 'gpt-4o-mini')}>
            {'pick openai'}
          </button>
          <button type="button" onClick={() => host.newConversation({})}>
            {'start conversation'}
          </button>
        </div>
      );
    },
  };
});

const providers = [
  { label: 'OpenAI', value: 'openai' },
  { label: 'Anthropic', value: 'anthropic' },
];
let form: UseFormReturn<AgentForm>;

function Harness({
  page,
  provider = 'openai',
}: {
  page: boolean;
  provider?: AgentForm['provider'];
}) {
  form = useForm<AgentForm>({
    defaultValues: { provider, model: 'gpt-4o', model_parameters: {} } as AgentForm,
  });
  /* Reading the flags subscribes this form to them, as the agent panel does. */
  const dirty = Object.keys(form.formState.dirtyFields).join(',');
  return (
    <WorkspaceContext.Provider value={page}>
      <FormProvider {...form}>
        <ModelSelect providers={providers} invalid={page} describedBy="model-error" />
        <output data-testid="dirty">{dirty}</output>
      </FormProvider>
    </WorkspaceContext.Provider>
  );
}

beforeEach(() => localStorage.clear());

describe.each([
  ['the sidebar builder', false],
  ['the full page editor', true],
])('ModelSelect in %s', (_mode, page) => {
  it('shows the form selection and lists only what an agent can run on', () => {
    render(<Harness page={page} />);
    expect(screen.getByTestId('model-field-button')).toHaveTextContent('openai/gpt-4o');
    expect(screen.getByTestId('listed')).toHaveTextContent('openai,anthropic');
  });

  it('writes a pick from another provider to the form and remembers it', () => {
    render(<Harness page={page} />);
    fireEvent.click(screen.getByRole('button', { name: 'pick anthropic' }));

    expect(form.getValues('provider')).toBe('anthropic');
    expect(form.getValues('model')).toBe('claude-opus');
    expect(screen.getByTestId('dirty')).toHaveTextContent('provider,model');
    expect(localStorage.getItem('lastAgentProvider')).toBe('anthropic');
    expect(localStorage.getItem('lastAgentModel')).toBe('claude-opus');
    expect(screen.getByTestId('model-field-button')).toHaveTextContent('anthropic/claude-opus');
  });

  it('changes only the model when the provider stays the same', () => {
    render(<Harness page={page} provider={{ label: 'OpenAI', value: 'openai' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'pick openai' }));

    expect(form.getValues('provider')).toEqual({ label: 'OpenAI', value: 'openai' });
    expect(form.getValues('model')).toBe('gpt-4o-mini');
    expect(screen.getByTestId('dirty')).toHaveTextContent(/^model$/);
    expect(localStorage.getItem('lastAgentModel')).toBe('gpt-4o-mini');
  });

  it('never starts a conversation', () => {
    render(<Harness page={page} />);
    expect(() =>
      act(() => {
        fireEvent.click(screen.getByRole('button', { name: 'start conversation' }));
      }),
    ).not.toThrow();
    expect(form.getValues('model')).toBe('gpt-4o');
  });
});

it('passes the field state through to the trigger', () => {
  render(<Harness page={true} />);
  const trigger = screen.getByTestId('model-field-button');
  expect(trigger).toHaveAttribute('id', 'provider');
  expect(trigger).toHaveAttribute('data-invalid', 'true');
  expect(trigger).toHaveAttribute('aria-describedby', 'model-error');
});
