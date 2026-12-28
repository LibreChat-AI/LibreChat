import { QueryKeys } from 'librechat-data-provider';
import userEvent from '@testing-library/user-event';
import { useForm, FormProvider } from 'react-hook-form';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TSkill, TSkillStatesResponse } from 'librechat-data-provider';
import type { SkillValues } from '../values';
import Settings from '../Settings';

const mockSave = jest.fn();
let mockSharedDefault = false;

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      updateSkillStates: (states: unknown) => mockSave(states),
    },
  };
});
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider/Skills'),
  useGetStartupConfig: () => ({
    data: { interface: { skills: { defaultActiveOnShare: mockSharedDefault } } },
    isLoading: false,
    isError: false,
  }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ user: { id: 'reader' } }),
  useCategories: () => ({ categories: [] }),
  useSkillActiveState: () => jest.requireActual('~/hooks/Skills/useSkillActiveState').default(),
}));

const shared = { _id: 'abc', name: 'closing', author: 'creator', source: 'inline' } as TSkill;

function Form({ skill }: { skill: TSkill }) {
  const form = useForm<SkillValues>();
  return (
    <FormProvider {...form}>
      <Settings skill={skill} readOnly={true} />
    </FormProvider>
  );
}

function mount(skill: TSkill, states: TSkillStatesResponse = {}) {
  const client = new QueryClient({
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  client.setQueryData([QueryKeys.skillStates], states);
  render(
    <QueryClientProvider client={client}>
      <Form skill={skill} />
    </QueryClientProvider>,
  );
}

const everywhere = () => screen.getByRole('switch', { name: 'com_ui_skill_available' });
const selected = () => screen.queryByRole('switch', { name: 'com_ui_skill_selected_agents' });

describe('whether a skill may run in the agents that selected it', () => {
  beforeEach(() => {
    mockSharedDefault = false;
    mockSave.mockReset().mockImplementation(async (states) => states);
  });

  it('stores off, and forgets it when it is turned on again', async () => {
    mount(shared);
    expect(selected()).toBeChecked();

    await userEvent.click(selected()!);
    await waitFor(() => expect(selected()).not.toBeChecked());
    expect(mockSave).toHaveBeenLastCalledWith({ abc: false });
    expect(everywhere()).not.toBeChecked();

    await userEvent.click(selected()!);
    await waitFor(() => expect(selected()).toBeChecked());
    expect(mockSave).toHaveBeenLastCalledWith({});
  });

  it('shows what is stored when saving fails', async () => {
    mockSave.mockRejectedValue(new Error('offline'));
    mount(shared);
    await userEvent.click(selected()!);
    await waitFor(() => expect(mockSave).toHaveBeenCalled());
    await waitFor(() => expect(selected()).toBeChecked());
  });

  it.each([
    ['a skill the user turned on everywhere', shared, { abc: true }, false],
    ['a skill of the user', { ...shared, author: 'reader' }, { abc: false }, false],
    ['a deployment skill', { ...shared, source: 'deployment' }, { abc: false }, false],
    ['a deployment that turns shared skills on', shared, { abc: false }, true],
  ])('is not asked for %s', (_name, skill, states, sharedDefault) => {
    mockSharedDefault = sharedDefault;
    mount(skill as TSkill, states as TSkillStatesResponse);
    expect(everywhere()).toBeInTheDocument();
    expect(selected()).not.toBeInTheDocument();
  });
});
