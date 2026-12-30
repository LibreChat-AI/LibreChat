import React, { useState } from 'react';
import '@testing-library/jest-dom/extend-expect';
import { useForm, FormProvider } from 'react-hook-form';
import { SkillsScope, dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TSkillSummary } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import { installSentinelObserver, reachListEnd } from 'test/sentinel';
import { makeSkill } from 'test/itemFactories';
import SkillsDialog from '../SkillsDialog';

const first = makeSkill({ _id: 'first', name: 'first-skill' });
const last = makeSkill({ _id: 'last', name: 'last-skill' });

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, listSkills: jest.fn() },
  };
});

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({}),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useSkillActiveState: () => ({ isActive: (skill: TSkillSummary) => skill._id !== 'last' }),
  useHasAccess: () => true,
  useAuthContext: () => ({ user: { id: 'user-1' } }),
  useToolFavorites: () => ({ favoriteKeys: new Set<string>(), toggle: jest.fn() }),
}));

jest.mock('~/components/Prompts', () => ({ CategoryIcon: () => <span aria-hidden="true" /> }));
jest.mock('~/components/Skills/dialogs', () => ({ CreateSkillDialog: () => null }));
jest.mock('../CategoryFilter', () => ({ __esModule: true, default: () => null }));
jest.mock('../ItemDialog/ItemDialog', () => ({ __esModule: true, default: () => null }));

const listSkills = jest.mocked(dataService.listSkills);

function Library({
  picked = [],
  authoring = true,
  save = () => {},
}: {
  picked?: string[];
  authoring?: boolean;
  save?: (value: AgentForm) => void;
}) {
  const [open, setOpen] = useState(true);
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false } },
        logger: { log: () => {}, warn: () => {}, error: () => {} },
      }),
  );
  const form = useForm<AgentForm>({
    defaultValues: {
      skills: picked,
      skills_scope: SkillsScope.selected,
      skills_enabled: true,
      skill_authoring_enabled: authoring,
    },
  });
  return (
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider value>
        <FormProvider {...form}>
          <form onSubmit={form.handleSubmit(save)}>
            {open && <SkillsDialog open onOpenChange={setOpen} agentId="agent-1" />}
            <input type="submit" value="Save" />
          </form>
        </FormProvider>
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  installSentinelObserver();
  listSkills
    .mockReset()
    .mockImplementation(({ cursor } = {}) =>
      Promise.resolve(
        cursor === 'p2'
          ? { skills: [first, last], has_more: false, after: null }
          : { skills: [first], has_more: true, after: 'p2' },
      ),
    );
});

test('appends a page in order and ignores the repeated boundary skill', async () => {
  render(<Library />);
  expect(await screen.findByText('first-skill')).toBeVisible();
  expect(screen.queryByText('last-skill')).not.toBeInTheDocument();
  await reachListEnd();
  expect(await screen.findByText('last-skill')).toBeVisible();
  expect(screen.getAllByText(/^(first|last)-skill$/).map((el) => el.textContent)).toEqual([
    'first-skill',
    'last-skill',
  ]);
  expect(listSkills.mock.calls.map(([params]) => params?.cursor)).toEqual([undefined, 'p2']);
});

test('a failed next page stays recoverable and Retry asks only for that page', async () => {
  listSkills
    .mockResolvedValueOnce({ skills: [first], has_more: true, after: 'p2' })
    .mockRejectedValueOnce(new Error('Unavailable'));

  render(<Library />);
  await screen.findByText('first-skill');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'last' } });
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_skills_list_load_error');
  expect(screen.queryByText('com_ui_no_results_found')).not.toBeInTheDocument();

  listSkills.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
  expect(await screen.findByText('last-skill')).toBeVisible();
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  expect(listSkills.mock.calls.map(([params]) => params?.cursor)).toEqual(['p2']);
});

test('retains a choice on an unloaded page in the draft when saving', async () => {
  let saved: AgentForm | undefined;
  render(
    <Library
      picked={['last']}
      save={(value) => {
        saved = value;
      }}
    />,
  );
  fireEvent.click(await screen.findByText('first-skill'));
  expect(screen.queryByText('last-skill')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_close' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(saved?.skills).toEqual(['last', 'first']));
});

test.each([true, false])(
  'the first pick from Off keeps the authoring choice (%s)',
  async (authoring) => {
    let saved: AgentForm | undefined;
    render(
      <Library
        authoring={authoring}
        picked={['first', 'last']}
        save={(value) => {
          saved = value;
        }}
      />,
    );
    await screen.findByText('first-skill');
    const off = screen.getByRole('radio', { name: 'com_ui_skills_mode_off' });
    fireEvent.click(off);
    expect(off).toBeChecked();
    fireEvent.click(screen.getByText('first-skill'));
    expect(screen.getByRole('radio', { name: 'com_ui_skills_mode_selected' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(saved).toMatchObject({
        skills: ['first'],
        skills_scope: SkillsScope.selected,
        skills_enabled: true,
        skill_authoring_enabled: authoring,
      }),
    );
  },
);

test('Off clears authoring and re-enabling restores it without dropping choices', async () => {
  let saved: AgentForm | undefined;
  render(
    <Library
      picked={['first']}
      save={(value) => {
        saved = value;
      }}
    />,
  );
  await screen.findByText('first-skill');
  fireEvent.click(screen.getByRole('radio', { name: 'com_ui_skills_mode_off' }));
  expect(screen.getByText('first-skill')).toBeVisible();
  fireEvent.click(screen.getByRole('radio', { name: 'com_ui_skills_mode_all' }));
  await reachListEnd();
  await waitFor(() =>
    expect(listSkills).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'p2' })),
  );
  await waitFor(() =>
    expect(screen.getByRole('list', { name: 'com_ui_skills' })).toHaveAttribute(
      'aria-busy',
      'false',
    ),
  );
  expect(screen.queryByText('last-skill')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_close' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(saved).toMatchObject({
      skills: ['first'],
      skills_scope: SkillsScope.all,
      skills_enabled: true,
      skill_authoring_enabled: true,
    }),
  );
});
