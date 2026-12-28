import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AgentSecretError, ContentTypes, dataService } from 'librechat-data-provider';
import type { OwnAgentSecret, StoredContentPart } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { render as renderInApp, screen, waitFor, within } from 'test/layout-test-utils';
import { mainTextareaId } from '~/common';
import { findNeeded } from '../own/find';
import Settings from '../own/Settings';
import Card from '../own/Card';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

jest.mock('~/hooks/AuthContext', () => ({
  ...jest.requireActual('~/hooks/AuthContext'),
  useAuthContext: () => ({ user: { id: 'me' } }),
}));

/** Each view starts with nothing loaded. */
const render = (ui: ReactElement) =>
  renderInApp(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

const missing: OwnAgentSecret = {
  agentId: 'agent_1',
  agentName: 'Harbor Guide',
  name: 'SHOP_TOKEN',
  hosts: ['api.example.com'],
  note: 'Read access is enough',
};
const saved = { ...missing, setAt: '2026-12-03T10:00:00.000Z' };
const line = '[own secrets needed: SHOP_TOKEN, OTHER_KEY. Not set for this command.]';

const command = (output: string, rest: object = {}, part: object = {}): StoredContentPart => ({
  type: ContentTypes.TOOL_CALL,
  ...part,
  [ContentTypes.TOOL_CALL]: {
    id: 'call_1',
    name: 'bash_tool',
    args: '{}',
    type: 'tool_call',
    executor: 'attached_workspace',
    output,
    ...rest,
  },
});

let list: jest.SpyInstance;
let save: jest.SpyInstance;
let remove: jest.SpyInstance;

beforeEach(() => {
  list = jest.spyOn(dataService, 'getOwnAgentSecrets');
  save = jest.spyOn(dataService, 'saveOwnAgentSecret').mockResolvedValue(saved);
  remove = jest.spyOn(dataService, 'deleteOwnAgentSecret').mockResolvedValue(undefined);
});

afterEach(() => jest.restoreAllMocks());

describe('findNeeded', () => {
  const output = `stdout:\n\n[exit code: 1]\n${line}`;
  const names = ['SHOP_TOKEN', 'OTHER_KEY'];

  it('reads the names from commands on a connected computer', () => {
    expect(findNeeded([undefined, command(output)], 'agent_1')).toEqual([
      { agentId: 'agent_1', names },
    ]);
  });

  it('keeps the agents of a reply apart', () => {
    expect(
      findNeeded([command(output), command(output, {}, { agentId: 'agent_2' })], 'agent_1'),
    ).toEqual([
      { agentId: 'agent_1', names },
      { agentId: 'agent_2', names },
    ]);
  });

  it('knows an agent that ran beside another one by its saved id', () => {
    const task = command('', {
      executor: undefined,
      subagentIdentity: { subagentAgentId: 'agent_2____1' },
      subagent_content: [command(output)],
    });
    const beside = command(output, {}, { agentId: 'agent_1____1' });
    expect(findNeeded([command(output), beside, task], 'agent_1')).toEqual([
      { agentId: 'agent_1', names },
      { agentId: 'agent_2', names },
    ]);
  });

  it('finds none in other output', () => {
    const elsewhere = command(output, { executor: undefined });
    const printed = command(`stdout:\n${line}\n\n[exit code: 0]`);
    expect(findNeeded([elsewhere, printed, command('')], 'agent_1')).toEqual([]);
    expect(findNeeded(undefined, 'agent_1')).toEqual([]);
  });
});

describe('the card under a reply', () => {
  it('takes a value, and goes away once it is there', async () => {
    list.mockResolvedValueOnce({ secrets: [missing] }).mockResolvedValue({ secrets: [saved] });
    const user = userEvent.setup();
    render(
      <>
        <Card agentId="agent_1" names={['SHOP_TOKEN']} />
        <textarea id={mainTextareaId} aria-label="Message" />
      </>,
    );
    await user.click(await screen.findByRole('button', { name: 'Add my value' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('For Harbor Guide on your own computer')).toBeInTheDocument();
    expect(dialog.getByText('Read access is enough')).toBeInTheDocument();
    await user.type(dialog.getByLabelText('SHOP_TOKEN'), 'made-up-value');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByText('Your own value is needed')).toBeNull());
    await waitFor(() => expect(screen.getByLabelText('Message')).toHaveFocus());
    expect(save).toHaveBeenCalledWith({
      agentId: 'agent_1',
      name: 'SHOP_TOKEN',
      value: 'made-up-value',
      hosts: ['api.example.com'],
    });
  });

  it('stays away where nothing is missing any more', async () => {
    list.mockResolvedValue({ secrets: [saved] });
    render(<Card agentId="agent_1" names={['SHOP_TOKEN']} />);
    await waitFor(() => expect(list).toHaveBeenCalledWith('agent_1'));
    expect(screen.queryByText('Your own value is needed')).toBeNull();
  });

  const failed = (status: number) =>
    new AxiosError('refused', undefined, undefined, undefined, {
      data: {},
      status,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
    });

  it('offers another try where the server could not say what is missing', async () => {
    list.mockRejectedValue(failed(408));
    const user = userEvent.setup();
    render(<Card agentId="agent_1" names={['SHOP_TOKEN']} />);
    expect(await screen.findByText(/^Could not check whether this agent needs/)).toBeVisible();
    list.mockResolvedValue({ secrets: [missing] });
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Add my value' })).toBeInTheDocument();
    expect(screen.queryByText(/^Could not check/)).toBeNull();
  });

  it('stays away for an agent that is out of reach', async () => {
    list.mockRejectedValue(failed(404));
    const { container } = render(<Card agentId="agent_1" names={['SHOP_TOKEN']} />);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await list.mock.results[0].value.catch(() => undefined);
    await waitFor(() => expect(container.querySelector('button')).toBeNull());
    expect(screen.queryByText(/^Could not check/)).toBeNull();
  });

  it.each([
    ['invalid_value', /^Enter 8 to 8192 plain characters/],
    ['values_too_long', /^The values saved for this agent are too long together/],
  ] as const)('says at the field why a value was not saved: %s', async (code, text) => {
    list.mockResolvedValue({ secrets: [missing] });
    save.mockRejectedValue(new AgentSecretError(code));
    const user = userEvent.setup();
    render(<Card agentId="agent_1" names={['SHOP_TOKEN']} />);
    await user.click(await screen.findByRole('button', { name: 'Add my value' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText('SHOP_TOKEN'), 'short');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await dialog.findByText(text)).toBeInTheDocument();
    expect(dialog.getByLabelText('SHOP_TOKEN')).toBeInvalid();
  });
});

describe('the values in Settings', () => {
  it('lists them, and removes one once that is confirmed', async () => {
    list.mockResolvedValue({ secrets: [saved, { ...missing, name: 'OTHER_KEY' }] });
    const user = userEvent.setup();
    render(<Settings />);
    await user.click(screen.getByRole('button', { name: 'My values for agents' }));
    expect(await screen.findByText(/^Harbor Guide · Saved on /)).toBeInTheDocument();
    expect(screen.getByText('Harbor Guide · Not added')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove SHOP_TOKEN' }));
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(remove).toHaveBeenCalledWith({ agentId: 'agent_1', name: 'SHOP_TOKEN' }),
    );
  });

  it('says that there are none', async () => {
    list.mockResolvedValue({ secrets: [] });
    const user = userEvent.setup();
    render(<Settings />);
    await user.click(screen.getByRole('button', { name: 'My values for agents' }));
    expect(await screen.findByText('No values yet')).toBeInTheDocument();
  });
});
