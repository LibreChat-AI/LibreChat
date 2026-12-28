import React from 'react';
import { RecoilRoot } from 'recoil';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { fireEvent, render, screen } from '@testing-library/react';
import type { NavLink } from '~/common';
import { ActivePanelProvider, useActivePanel } from '~/Providers/ActivePanelContext';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import AgentPanelSwitch from '../AgentPanelSwitch';
import Nav from '../../Nav';

const mockObserved: boolean[] = [];

jest.mock('~/Providers', () => jest.requireActual('~/Providers/ActivePanelContext'));

jest.mock('~/Providers/AgentPanelContext', () => {
  const React = jest.requireActual('react');
  const Context = React.createContext(null);
  return {
    AgentPanelProvider: ({
      children,
      observeToolAuthorization,
    }: {
      children: React.ReactNode;
      observeToolAuthorization: boolean;
    }) => {
      const [activePanel, setActivePanel] = React.useState('builder');
      const [agent_id, setCurrentAgentId] = React.useState(undefined);
      mockObserved.push(observeToolAuthorization);
      const value = {
        agent_id,
        activePanel,
        setActivePanel,
        setCurrentAgentId,
        agentsConfig: {},
        endpointsConfig: {},
      };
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
}));

jest.mock('~/hooks/useResourcePermissions', () => ({
  useResourcePermissions: () => ({ hasPermission: () => true, isLoading: false }),
}));

jest.mock('~/data-provider', () => {
  const query = () => ({ data: undefined, isInitialLoading: false, isFetching: false });
  const mutation = () => ({ mutate: jest.fn(), reset: jest.fn(), isLoading: false });
  return {
    useGetAgentByIdQuery: query,
    useGetExpandedAgentByIdQuery: query,
    useCreateAgentMutation: mutation,
    useUpdateAgentMutation: mutation,
    useUploadAgentAvatarMutation: mutation,
  };
});

jest.mock('~/data-provider/Endpoints/models', () => ({
  useModelCatalog: () => ({ data: {}, endpointQueries: {} }),
}));

jest.mock('../AgentConfig', () => ({
  __esModule: true,
  default: function Config() {
    const { register } = jest.requireActual('react-hook-form').useFormContext();
    return (
      <>
        <input aria-label="Name" {...register('name', { required: true })} />
        <input aria-label="Description" {...register('description')} />
      </>
    );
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
jest.mock('../Version/VersionPanel', () => ({
  __esModule: true,
  default: function Versions() {
    const { setActivePanel } = jest
      .requireMock('~/Providers/AgentPanelContext')
      .useAgentPanelContext();
    return (
      <button type="button" onClick={() => setActivePanel('builder')}>
        {'Back to builder'}
      </button>
    );
  },
}));
jest.mock('../AgentSelect', () => ({ __esModule: true, default: () => null }));
jest.mock('../Automations', () => ({ __esModule: true, default: () => null }));
jest.mock('../Channels', () => ({ __esModule: true, default: () => null }));

const links = [
  { id: 'agents', Component: AgentPanelSwitch },
  { id: 'files', Component: () => <p>{'Attached files'}</p> },
] as unknown as NavLink[];

function Rail() {
  const { setActive } = useActivePanel();
  const ask = useAskBeforeLeaving();
  return (
    <>
      <button type="button" onClick={() => ask(() => undefined)}>
        {'Leave'}
      </button>
      <button type="button" onClick={() => setActive('agents')}>
        {'Agents'}
      </button>
      <button type="button" onClick={() => setActive('files')}>
        {'Files'}
      </button>
    </>
  );
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const type = (value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value } });

function openBuilder() {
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
}

describe('agent builder unsaved edits', () => {
  beforeEach(() => {
    mockObserved.length = 0;
  });

  it('survive a visit to another side panel section, which the hidden builder does not observe', () => {
    openBuilder();
    type('Research helper');

    click('Files');
    expect(screen.getByText('Attached files')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument();

    click('Agents');
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Research helper');
  });

  it('survive a look at the version history', async () => {
    openBuilder();
    type('Research helper');

    click('Version history');
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument();

    click('Back to builder');
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Research helper');
  });

  it('come back into view when a field error stops the save made on leaving', async () => {
    openBuilder();
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), {
      target: { value: 'Plans trips' },
    });
    click('Version history');
    click('Files');

    click('Leave');
    click('com_agents_editor_leave_save');

    expect(await screen.findByRole('textbox', { name: 'Name' })).toBeInTheDocument();
  });

  it('do not keep a builder mounted once there are none', () => {
    openBuilder();
    type('Research helper');
    type('');

    click('Files');

    expect(screen.queryByRole('form', { hidden: true })).not.toBeInTheDocument();
  });
});
