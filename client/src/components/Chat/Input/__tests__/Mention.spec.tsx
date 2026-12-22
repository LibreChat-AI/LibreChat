import { atom, RecoilRoot } from 'recoil';
import { fireEvent, render, screen } from '@testing-library/react';
import Mention from '../Mention';

const mockModels = { gateway: ['claude-opus-4-8', 'claude-haiku-4-5'], openAI: ['gpt-4o'] };
const mockSpecs = [{ name: 'helper', label: 'Opus helper', preset: { endpoint: 'openAI' } }];
const mockEndpoints = {
  gateway: { order: 0, modelLabels: { 'claude-opus-4-8': ' Opus 4.8 ' } },
  openAI: { order: 1 },
  agents: { order: 2 },
};
const mockNames = Object.keys(mockEndpoints);
const mockAgents = [{ id: 'agent_1', name: 'Opus reviewer' }];
const mockPresets = [{ presetId: 'p1', title: 'My opus preset', endpoint: 'openAI' }];
const mockStartup = { interface: { modelSelect: true, presets: true } };
const mockSelect = jest.fn();

jest.mock('~/data-provider', () => ({
  useGetPresetsQuery: () => ({ data: mockPresets, isLoading: false }),
  useModelCatalog: () => ({ data: mockModels, isLoading: false }),
  useGetStartupConfig: () => ({ data: mockStartup, isLoading: false }),
  useGetEndpointsQuery: (options?: { select?: unknown }) => ({
    data: options?.select ? mockNames : mockEndpoints,
    isLoading: false,
  }),
  useListAgentsQuery: (
    _params: unknown,
    { select }: { select: (found: { data: typeof mockAgents }) => unknown },
  ) => {
    const { useMemo } = jest.requireActual<typeof import('react')>('react');
    return { data: useMemo(() => select({ data: mockAgents }), [select]), isLoading: false };
  },
}));
jest.mock('~/hooks/Agents/specs', () => ({ __esModule: true, default: () => mockSpecs }));
jest.mock('~/hooks/useCatalogWarmup', () => ({ useCatalogReady: () => true }));
jest.mock('~/hooks/Roles/useHasAccess', () => ({ __esModule: true, default: () => true }));
jest.mock('~/hooks/Input/useSelectMention', () => ({
  __esModule: true,
  default: () => ({ onSelectMention: mockSelect }),
}));
jest.mock('~/Providers/ComposerPreferencesContext', () => ({
  useComposerPreferences: () => ({ modularChat: true }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useGetConversation: () => () => null,
}));
jest.mock('~/components/Endpoints', () => ({ EndpointIcon: () => null }));

const shown = atom({ key: 'mention-spec-shown', default: true });

beforeEach(() => {
  mockSelect.mockClear();
  Element.prototype.scrollIntoView = jest.fn();
  const textarea = document.createElement('textarea');
  textarea.value = '@';
  render(
    <RecoilRoot>
      <Mention
        index={0}
        popoverAtom={shown}
        newConversation={jest.fn()}
        textAreaRef={{ current: textarea }}
      />
    </RecoilRoot>,
  );
});

const type = (value: string) =>
  fireEvent.change(screen.getByRole('combobox'), { target: { value } });
const rows = () => screen.getAllByRole('option').map((row) => row.textContent);

it('lists specs, endpoints, agents, presets and models in that order', () => {
  expect(rows().map((row) => row?.replace(/:.*/, ''))).toEqual([
    'Opus helper',
    'gateway',
    'OpenAI',
    'My Agents',
    'Opus reviewer',
    expect.stringContaining('My opus preset'),
    'Opus 4.8',
    'claude-haiku-4-5',
    'gpt-4o',
  ]);
});

it('ranks every kind of entry together, whatever it is', () => {
  type('opus');
  const found = rows();
  expect(found).toHaveLength(4);
  expect(found.slice(0, 3)).toEqual(['Opus 4.8', 'Opus helper', 'Opus reviewer']);
  expect(found[3]).toContain('My opus preset');
});

it('lists the models of an endpoint by their labels and switches to the model picked', () => {
  fireEvent.click(screen.getByText('gateway'));
  expect(rows()).toEqual(['Opus 4.8', 'claude-haiku-4-5']);

  type('claude-opus-4-8');
  fireEvent.click(screen.getByText('Opus 4.8'));
  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(mockSelect.mock.calls[0][0]).toMatchObject({
    type: 'model',
    value: 'claude-opus-4-8',
    endpoint: 'gateway',
  });
  expect(screen.queryByRole('combobox')).toBeNull();
});

it('lists the agents behind their endpoint and switches to the agent picked', () => {
  fireEvent.click(screen.getByText('My Agents'));
  expect(rows()).toEqual(['Opus reviewer']);
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  expect(mockSelect.mock.calls[0][0]).toMatchObject({ type: 'agents', value: 'agent_1' });
});
