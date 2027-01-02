import React from 'react';
import { RecoilRoot } from 'recoil';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { NavLink } from '~/common';
import { ActivePanelProvider, useActivePanel } from '~/Providers/ActivePanelContext';
import AgentPanelSwitch from '../AgentPanelSwitch';
import Nav from '../../Nav';

const mockRestored: number[] = [];
const mockToasts: string[] = [];
const mockSave: { fail?: () => void } = {};

const mockAgents = {
  agent_a: { id: 'agent_a', _id: 'a', name: 'Alpha', tools: [], version: 2, isEditable: true },
  agent_b: { id: 'agent_b', _id: 'b', name: 'Beta', tools: [], version: 1, isEditable: true },
};

jest.mock('~/Providers', () => ({
  ...jest.requireActual('~/Providers/ActivePanelContext'),
  useAgentPanelContext: () =>
    jest.requireMock('~/Providers/AgentPanelContext').useAgentPanelContext(),
}));

jest.mock('~/Providers/AgentPanelContext', () => {
  const React = jest.requireActual('react');
  const Context = React.createContext(null);
  return {
    AgentPanelProvider: ({ children }: { children: React.ReactNode }) => {
      const [activePanel, setActivePanel] = React.useState('builder');
      const [agent_id, setCurrentAgentId] = React.useState(undefined);
      const value = { agent_id, activePanel, setActivePanel, setCurrentAgentId };
      return <Context.Provider value={value}>{children}</Context.Provider>;
    },
    useAgentPanelContext: () => React.useContext(Context),
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => false,
  useAuthContext: () => ({ user: { id: 'user-1', role: 'USER' } }),
  useSelectAgent: () => ({ onSelect: jest.fn() }),
  useAgentDefaultPermissionLevel: () => 1,
}));

jest.mock('~/hooks/useResourcePermissions', () => ({
  useResourcePermissions: () => ({ hasPermission: () => true, isLoading: false }),
}));

jest.mock('~/data-provider', () => {
  const idle = { data: undefined, isSuccess: false, isInitialLoading: false, isFetching: false };
  const queries = new Map<string, object>();
  const agentQuery = (id?: string) => {
    const data = mockAgents[id as keyof typeof mockAgents];
    if (data && !queries.has(data.id)) {
      queries.set(data.id, { ...idle, data, isSuccess: true });
    }
    return queries.get(id ?? '') ?? idle;
  };
  const mutation = () => ({ mutate: jest.fn(), reset: jest.fn(), isLoading: false });
  return {
    useGetStartupConfig: () => ({ data: undefined }),
    useListAgentsQuery: (_: unknown, options: { select: (res: object) => unknown }) => {
      const React = jest.requireActual('react');
      const [data] = React.useState(() => options.select({ data: Object.values(mockAgents) }));
      return { data };
    },
    useGetAgentByIdQuery: agentQuery,
    useGetExpandedAgentByIdQuery: agentQuery,
    useGetAgentVersionsQuery: () => ({ data: [{ name: 'Older' }], isLoading: false }),
    useRevertAgentVersionMutation: () => ({
      mutate: ({ version_index }: { version_index: number }) => mockRestored.push(version_index),
      isLoading: false,
    }),
    useCreateAgentMutation: mutation,
    /** A save that stays in flight until the test fails it. */
    useUpdateAgentMutation: (options: {
      onMutate: (variables: object) => void;
      onError: (error: Error, variables: object) => void;
    }) => {
      const React = jest.requireActual('react');
      const [isLoading, setLoading] = React.useState(false);
      const mutateAsync = (variables: object) => {
        options.onMutate(variables);
        mockSave.fail = () => options.onError(new Error('offline'), variables);
        setLoading(true);
        return new Promise(() => undefined);
      };
      return { ...mutation(), mutateAsync, isLoading };
    },
    useUploadAgentAvatarMutation: mutation,
  };
});

jest.mock('~/data-provider/Endpoints/models', () => ({
  useModelCatalog: () => ({ data: {}, endpointQueries: {} }),
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({
    showToast: ({ message }: { message: string }) => mockToasts.push(message),
  }),
  ControlCombobox: ({
    items,
    setValue,
  }: {
    items: { label: string; value: string }[];
    setValue: (value: string) => void;
  }) => (
    <>
      {items.map((item) => (
        <button key={item.value} type="button" onClick={() => setValue(item.value)}>
          {`Pick ${item.label}`}
        </button>
      ))}
    </>
  ),
}));

jest.mock('../AgentConfig', () => ({
  __esModule: true,
  default: function Config() {
    const { register } = jest.requireActual('react-hook-form').useFormContext();
    return <input aria-label="Name" {...register('name')} />;
  },
}));
jest.mock('../AgentFooter', () => ({
  __esModule: true,
  default: ({ setActivePanel }: { setActivePanel: (panel: string) => void }) => (
    <button type="button" onClick={() => setActivePanel('version')}>
      {'Version history'}
    </button>
  ),
}));
jest.mock('../Version/VersionContent', () => ({
  __esModule: true,
  default: ({ onRestore }: { onRestore: (index: number) => void }) => (
    <button type="button" onClick={() => onRestore(0)}>
      {'Restore older version'}
    </button>
  ),
}));
jest.mock('../Automations', () => ({ __esModule: true, default: () => null }));
jest.mock('../Channels', () => ({ __esModule: true, default: () => null }));

const links = [{ id: 'agents', Component: AgentPanelSwitch }] as unknown as NavLink[];

function Rail() {
  const { setActive } = useActivePanel();
  return (
    <button type="button" onClick={() => setActive('agents')}>
      {'Agents'}
    </button>
  );
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const name = () => screen.getByRole('textbox', { name: 'Name' });
const type = (value: string) => fireEvent.change(name(), { target: { value } });
const asked = () => screen.queryByRole('dialog');

async function openAlpha() {
  render(
    <JotaiProvider store={createStore()}>
      <RecoilRoot>
        <ActivePanelProvider>
          <Rail />
          <Nav links={links} />
        </ActivePanelProvider>
      </RecoilRoot>
    </JotaiProvider>,
  );
  click('Agents');
  click('Pick Alpha');
  expect(await screen.findByDisplayValue('Alpha')).toBeInTheDocument();
}

describe('agent builder replacing unsaved edits', () => {
  it('asks first, keeps the edits on staying and opens the chosen agent on discard', async () => {
    await openAlpha();
    type('Renamed');

    click('Pick Beta');
    click('com_agents_editor_leave_keep');
    expect(name()).toHaveValue('Renamed');

    click('Pick Beta');
    click('com_agents_editor_leave_discard');
    expect(await screen.findByDisplayValue('Beta')).toBeInTheDocument();
  });

  it('asks only about what was typed after a running save, and still reports its failure', async () => {
    await openAlpha();
    type('Sent');
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: 'Agent configuration form' }));
    });

    type('Sent!');
    click('Pick Beta');
    click('com_agents_editor_leave_keep');
    expect(name()).toHaveValue('Sent!');

    type('Sent');
    click('Pick Beta');
    expect(await screen.findByDisplayValue('Beta')).toBeInTheDocument();
    expect(asked()).not.toBeInTheDocument();

    mockToasts.length = 0;
    act(() => mockSave.fail?.());
    expect(mockToasts).toEqual([expect.stringContaining('com_agents_update_error')]);
    expect(name()).toHaveValue('Beta');
  });

  it('asks before a restored version replaces them', async () => {
    await openAlpha();
    type('Renamed');
    click('Version history');

    click('Restore older version');
    expect(asked()).toHaveTextContent('com_agents_editor_restore_title');
    expect(mockRestored).toEqual([]);

    click('com_agents_editor_leave_discard');
    expect(mockRestored).toEqual([0]);
  });

  it('asks nothing while nothing is changed, not even the browser on a reload', async () => {
    const reload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await openAlpha();
    expect(reload()).toBe(false);
    click('Pick Beta');
    expect(await screen.findByDisplayValue('Beta')).toBeInTheDocument();
    expect(asked()).not.toBeInTheDocument();

    type('Renamed');
    expect(reload()).toBe(true);
  });
});
