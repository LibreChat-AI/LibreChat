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
const agents = [{ id: 'agent_1', name: 'Opus reviewer' }];
/** What the server has answered with so far; a test changes one and calls `update`. */
let mockModelsData: typeof mockModels | undefined;
let mockEndpointsData: Partial<typeof mockEndpoints>;
let mockNames: string[];
let mockAgents: typeof agents | undefined;
const mockPresets = [{ presetId: 'p1', title: 'My opus preset', endpoint: 'openAI' }];
const mockStartup = { interface: { modelSelect: true, presets: true } };
const mockSelect = jest.fn();

jest.mock('~/data-provider', () => ({
  useGetPresetsQuery: () => ({ data: mockPresets, isLoading: false }),
  useModelCatalog: () => ({ data: mockModelsData, isLoading: !mockModelsData }),
  useGetStartupConfig: () => ({ data: mockStartup, isLoading: false }),
  useGetEndpointsQuery: (options?: { select?: unknown }) => ({
    data: options?.select ? mockNames : mockEndpointsData,
    isLoading: false,
  }),
  useListAgentsQuery: (
    _params: unknown,
    { select }: { select: (found: { data: typeof mockAgents }) => unknown },
  ) => {
    const { useMemo } = jest.requireActual<typeof import('react')>('react');
    const found = mockAgents;
    return {
      data: useMemo(() => found && select({ data: found }), [found, select]),
      isLoading: !found,
    };
  },
}));
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: undefined }) }));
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

let update: () => void;

beforeEach(() => {
  mockSelect.mockClear();
  mockModelsData = mockModels;
  mockEndpointsData = mockEndpoints;
  mockNames = Object.keys(mockEndpoints);
  mockAgents = agents;
  Element.prototype.scrollIntoView = jest.fn();
  const textarea = document.createElement('textarea');
  textarea.value = '@';
  const textAreaRef = { current: textarea };
  /* A new callback each time, so the memoized popover draws again. */
  const ui = () => (
    <RecoilRoot>
      <Mention
        index={0}
        popoverAtom={shown}
        newConversation={jest.fn()}
        textAreaRef={textAreaRef}
      />
    </RecoilRoot>
  );
  const { rerender } = render(ui());
  update = () => rerender(ui());
});

const type = (value: string) =>
  fireEvent.change(screen.getByRole('combobox'), { target: { value } });
const rows = () => screen.getAllByRole('option').map((row) => row.textContent);

it('lists specs, endpoints, agents, presets and models in that order', () => {
  expect(rows().map((row) => row?.replace(/:.*/, ''))).toEqual([
    'Opus helper',
    'gateway',
    'OpenAI',
    'My agents',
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
  fireEvent.click(screen.getByText('My agents'));
  expect(rows()).toEqual(['Opus reviewer']);
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  expect(mockSelect.mock.calls[0][0]).toMatchObject({ type: 'agents', value: 'agent_1' });
});

it.each([
  {
    endpoint: 'My agents',
    label: 'Opus reviewer',
    value: 'agent_1',
    unload: () => (mockAgents = undefined),
    load: () => (mockAgents = agents),
  },
  {
    endpoint: 'gateway',
    label: 'claude-haiku-4-5',
    value: 'claude-haiku-4-5',
    unload: () => (mockModelsData = undefined),
    load: () => (mockModelsData = mockModels),
  },
])(
  'lists what loads after $endpoint was opened, keeping the search',
  ({ endpoint, label, value, unload, load }) => {
    unload();
    update();
    fireEvent.click(screen.getByText(endpoint));
    type(label);
    expect(screen.queryByRole('option')).toBeNull();

    load();
    update();

    expect(screen.getByRole('combobox')).toHaveValue(label);
    expect(rows()).toEqual([label]);
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    expect(mockSelect.mock.calls[0][0]).toMatchObject({ value });
  },
);

it('goes back to the first list once the opened endpoint is gone', () => {
  fireEvent.click(screen.getByText('gateway'));

  const { gateway: _gone, ...rest } = mockEndpoints;
  mockEndpointsData = rest;
  mockNames = Object.keys(rest);
  update();

  expect(rows()).toContain('OpenAI');
  expect(rows()).not.toContain('gateway');
  expect(rows()).toContain('Opus helper');

  mockEndpointsData = mockEndpoints;
  mockNames = Object.keys(mockEndpoints);
  update();

  expect(rows()).toContain('gateway');
  expect(rows()).toContain('Opus helper');
});
