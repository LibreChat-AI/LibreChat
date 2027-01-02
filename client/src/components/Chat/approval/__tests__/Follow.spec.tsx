import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { FollowChoiceProps } from '@librechat/chat/react';
import type { RunGrantView } from 'librechat-data-provider';
import FollowChoice from '../Follow';

const mockOffer = jest.fn();
const mockGrant = jest.fn();
let mockFollowed: object[] = [];

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: object) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));
jest.mock('~/hooks/useLoadFailure', () => ({
  useQueryFailure: () => null,
  retryAction: () => undefined,
}));
jest.mock('~/data-provider/queries', () => ({ useAvailableToolsQuery: () => ({}) }));
jest.mock('~/data-provider/Events', () => ({
  useEventOffer: (_id: string, enabled: boolean) => ({ data: enabled ? mockOffer() : undefined }),
  useEventGrant: (_id: string, enabled: boolean) => ({ data: enabled ? mockGrant() : undefined }),
  useFollowedItems: () => ({ data: mockFollowed }),
}));

jest.mock('~/data-provider/Schedules/consent', () => ({
  useScheduleMCPOffer: (id: string) => ({ data: id ? mockOffer() : undefined }),
}));

const HOUR = 3_600_000;
const READ = 'issue_read_mcp_github';
const view = (overrides: Partial<RunGrantView> = {}): RunGrantView => ({
  state: 'missing',
  revision: null,
  expiresAtMs: null,
  targets: [],
  allowed: {},
  changed: {},
  asking: {},
  tools: {
    offered: ['execute_code', READ, 'web_search'],
    allowed: [],
    servers: ['github'],
    effects: { [READ]: 'reads' },
  },
  everything: false,
  approval: false,
  required: true,
  requireAfterMs: null,
  offer: { digest: 'd'.repeat(64), maxLifetimeHours: 168 },
  ...overrides,
});
const held = (allowed: string[], hours = 100): RunGrantView =>
  view({
    state: 'active',
    revision: 'r1',
    expiresAtMs: Date.now() + hours * HOUR,
    tools: { ...view().tools, allowed },
  });
const needs = { tools: ['execute_code', READ], why: 'To fix findings' };

const onDecide = jest.fn();
function Card(asked: Pick<FollowChoiceProps, 'subscribe' | 'schedule'>) {
  const [choice, setChoice] = useState<Pick<FollowChoiceProps, 'active' | 'access'>>({
    active: null,
  });
  return (
    <MemoryRouter>
      <FollowChoice
        {...choice}
        {...asked}
        agent="Lia"
        disabled={false}
        allowed={['approve', 'reject', 'respond']}
        onDecide={(active, access) => {
          onDecide(active, access);
          setChoice({ active, access });
        }}
      />
    </MemoryRouter>
  );
}
const show = (subscribe: Partial<FollowChoiceProps['subscribe']> = {}) =>
  render(
    <Card subscribe={{ item: 'acme/widget#42', agentId: 'agent_1', days: 7, ...subscribe }} />,
  );
const showSchedule = (schedule: Partial<FollowChoiceProps['schedule']> = {}) =>
  render(
    <Card
      schedule={{ name: 'Check', prompt: 'Check', here: false, agentId: 'agent_1', ...schedule }}
    />,
  );
const answers = () =>
  screen
    .getAllByRole('button')
    .filter((button) => button.hasAttribute('aria-pressed'))
    .map((button) => button.textContent);
const button = (name: string | RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  jest.clearAllMocks();
  mockFollowed = [];
  mockOffer.mockReturnValue(view());
  mockGrant.mockReturnValue(held([READ]));
});

it('shows what the agent asks for and chooses none of it', async () => {
  show({ needs });
  expect(answers()).toEqual([
    'com_ui_follow_with:2',
    'com_ui_follow_without',
    'com_ui_follow_not',
    'com_ui_respond',
  ]);
  for (const answer of screen.getAllByRole('button', { pressed: false })) {
    expect(answer).toBeInTheDocument();
  }
  expect(screen.queryByRole('button', { pressed: true })).toBeNull();
  expect(onDecide).not.toHaveBeenCalled();
  expect(screen.getByText('com_ui_follow_why:Lia,To fix findings')).toBeInTheDocument();
  expect(screen.getByText('com_ui_run_code')).toBeInTheDocument();
  expect(screen.getByText('com_ui_access_deletes')).toBeInTheDocument();
  expect(button('com_ui_access_reading:1')).toBeInTheDocument();

  await userEvent.click(button('com_ui_follow_with:2'));
  expect(onDecide).toHaveBeenLastCalledWith('approve', {
    offerDigest: 'd'.repeat(64),
    expectedRevision: null,
    lifetimeHours: 168,
    allow: {},
    tools: ['execute_code', READ],
  });
});

it('names each skill on offer where the agent asks for its skills', async () => {
  const refunds = `skills:${'a'.repeat(24)}`;
  const offered = ['web_search', refunds];
  mockOffer.mockReturnValue(
    view({ tools: { offered, allowed: [], labels: { [refunds]: 'refunds' } } }),
  );
  show({ needs: { tools: ['skills'] } });
  expect(screen.getByText('com_ui_events_skill:refunds')).toBeInTheDocument();
  expect(screen.queryByText(/^com_ui_access_absent/)).toBeNull();
  await userEvent.click(button('com_ui_follow_with:1'));
  expect(onDecide).toHaveBeenLastCalledWith(
    'approve',
    expect.objectContaining({ tools: [refunds] }),
  );
});

it('brings the list into view as it opens', async () => {
  const scroll = jest.spyOn(Element.prototype, 'scrollIntoView');
  show({ needs });
  expect(scroll).not.toHaveBeenCalled();
  await userEvent.click(button('com_ui_events_notice_choose'));
  expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
  const [list] = scroll.mock.contexts;
  expect(list).toContainElement(screen.getByRole('checkbox', { name: 'com_ui_web_search' }));
  await userEvent.click(screen.getByRole('checkbox', { name: 'com_ui_web_search' }));
  expect(scroll).toHaveBeenCalledTimes(1);
});

it('ticks nothing that was allowed once and has ended', async () => {
  mockGrant.mockReturnValue({ ...held([READ], -1), state: 'expired' });
  show({ subscription: 'sub_1' });
  await userEvent.click(button('com_ui_events_notice_choose'));
  for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked();
});

it('guesses nothing when the agent names no tools', async () => {
  show();
  expect(answers()[0]).toBe('com_ui_follow_without');
  await userEvent.click(button('com_ui_events_notice_choose'));
  for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked();
  expect(onDecide).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('checkbox', { name: 'com_ui_web_search' }));
  expect(onDecide).toHaveBeenLastCalledWith(
    'approve',
    expect.objectContaining({ tools: ['web_search'] }),
  );
  await userEvent.click(screen.getByRole('checkbox', { name: 'com_ui_web_search' }));
  expect(onDecide).toHaveBeenLastCalledWith(null, undefined);
});

it('opens the list with what the chosen answer allows', async () => {
  const ticked = () =>
    screen.getAllByRole('checkbox', { checked: true }).map((box) => box.getAttribute('id'));
  const open = () => userEvent.click(button('com_ui_events_notice_choose'));
  show({ needs });
  await userEvent.click(button('com_ui_follow_with:2'));
  await open();
  expect(ticked()).toEqual([
    expect.stringMatching(/-execute_code$/),
    expect.stringMatching(new RegExp(`-${READ}$`)),
  ]);
  // Looking changes nothing. Leaving one out does.
  expect(onDecide).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole('checkbox', { name: 'com_ui_run_code' }));
  expect(onDecide).toHaveBeenLastCalledWith('approve', expect.objectContaining({ tools: [READ] }));
  expect(button('com_ui_follow_chosen:1')).toHaveAttribute('aria-pressed', 'true');
  await userEvent.click(button('com_ui_follow_without'));
  await open();
  expect(screen.queryAllByRole('checkbox', { checked: true })).toEqual([]);
});

it('says until when access would last, and until when it does, to the minute', () => {
  const view = show({ needs });
  const end = screen.getByText(/^com_ui_access_until:/).textContent ?? '';
  expect(end).toMatch(/\d:\d\d\D/);
  expect(end).not.toMatch(/\d:\d\d:\d\d/);
  view.unmount();
  mockGrant.mockReturnValue(held(['execute_code', READ]));
  show({ needs, subscription: 'sub_1' });
  expect(screen.getByText(/^com_ui_schedule_consent_deadline:/)).toBeInTheDocument();
  expect(screen.queryByText(/^com_ui_access_until:/)).toBeNull();
});

it('follows without tools, and can turn the follow down', async () => {
  show({ needs });
  await userEvent.click(button('com_ui_follow_without'));
  expect(onDecide).toHaveBeenLastCalledWith('approve', 'none');
  await userEvent.click(button('com_ui_follow_not'));
  expect(onDecide).toHaveBeenLastCalledWith('reject', undefined);
});

it('does not ask again for what is allowed already, and says who shares it', async () => {
  mockGrant.mockReturnValue(held(['execute_code', READ]));
  mockFollowed = [
    { label: 'acme/widget#1' },
    { label: 'acme/widget#2', tools: false },
    { label: 'acme/widget#42' },
  ];
  show({ needs, subscription: 'sub_1' });
  expect(answers()).toEqual([
    'com_ui_follow_has:2',
    'com_ui_follow_without',
    'com_ui_follow_not',
    'com_ui_respond',
  ]);
  expect(screen.getByText('com_ui_follow_covers:1')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'com_ui_access_change' })).toHaveAttribute(
    'href',
    expect.stringContaining('subscription=sub_1'),
  );
  await userEvent.click(button('com_ui_follow_has:2'));
  expect(onDecide).toHaveBeenLastCalledWith('approve', { keep: 'r1' });
});

it('offers only what is missing, and never ends the access there is any sooner', async () => {
  mockGrant.mockReturnValue(held([READ], 120));
  show({ needs, subscription: 'sub_1', days: 1 });
  expect(answers().slice(0, 3)).toEqual([
    'com_ui_follow_add:1',
    'com_ui_follow_keep',
    'com_ui_follow_without',
  ]);
  await userEvent.click(button('com_ui_follow_add:1'));
  expect(onDecide).toHaveBeenLastCalledWith(
    'approve',
    expect.objectContaining({
      tools: [READ, 'execute_code'],
      lifetimeHours: 120,
      expectedRevision: 'r1',
    }),
  );
});

it('names every tool that can change something before the choice counts', async () => {
  const many = Array.from({ length: 9 }, (_, index) => `tool_${index}`);
  mockOffer.mockReturnValue(view({ tools: { offered: many, allowed: [] } }));
  show({ needs: { tools: [...many, 'gone_tool'] } });
  expect(screen.queryByText(/tool_8/)).toBeNull();
  expect(screen.getByText('com_ui_access_absent:gone_tool')).toBeInTheDocument();
  await userEvent.click(button('com_ui_access_more:3'));
  expect(screen.getByText(/tool_8/)).toBeInTheDocument();
  expect(onDecide).not.toHaveBeenCalled();
});

it('opens the folded names by itself once the choice is taken', async () => {
  const many = Array.from({ length: 9 }, (_, index) => `tool_${index}`);
  mockOffer.mockReturnValue(view({ tools: { offered: many, allowed: [] } }));
  show({ needs: { tools: many } });
  await userEvent.click(button('com_ui_follow_with:9'));
  expect(screen.getByText(/tool_8/)).toBeInTheDocument();
});

it('can follow without tools while the list is still loading', async () => {
  mockOffer.mockReturnValue(undefined);
  show({ needs });
  expect(screen.queryByText(/com_ui_follow_with:/)).toBeNull();
  await userEvent.click(button('com_ui_follow_without'));
  expect(onDecide).toHaveBeenLastCalledWith('approve', 'none');
});

describe('a new schedule', () => {
  const target = (serverName: string, tools: string[]): RunGrantView['targets'][number] => ({
    resource: {
      serverName,
      url: 'https://crm.test/mcp',
      configurationRevision: 'c1',
      credentialMode: 'static',
      issuer: null,
      audience: null,
      scopes: [],
    },
    permittedTools: [{ agentId: 'agent_1', tools }],
    policyRevision: 'p1',
  });

  it('asks in its own words, chooses nothing, and lasts as long as the schedule', async () => {
    showSchedule({ needs, minutes: 120 });
    expect(answers()).toEqual([
      'com_ui_schedule_with:2',
      'com_ui_schedule_without',
      'com_ui_schedule_not',
      'com_ui_respond',
    ]);
    expect(screen.queryByRole('button', { pressed: true })).toBeNull();
    expect(onDecide).not.toHaveBeenCalled();
    expect(screen.getByText(/^com_ui_access_until/)).toBeInTheDocument();
    expect(screen.queryByText(/^com_ui_follow_covers/)).toBeNull();
    expect(screen.queryByText('com_ui_schedule_access_early')).toBeNull();
    await userEvent.click(button('com_ui_schedule_with:2'));
    expect(onDecide).toHaveBeenLastCalledWith(
      'approve',
      expect.objectContaining({ lifetimeHours: 26, tools: ['execute_code', READ] }),
    );
    await userEvent.click(button('com_ui_schedule_without'));
    expect(onDecide).toHaveBeenLastCalledWith('approve', 'none');
  });

  it('guesses no tools, and says when the server ends the access before the last run', async () => {
    showSchedule({ cron: '0 9 * * *' });
    expect(answers()[0]).toBe('com_ui_schedule_without');
    await userEvent.click(button('com_ui_events_notice_choose'));
    expect(screen.getByText('com_ui_schedule_access_early')).toBeInTheDocument();
    for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked();
    await userEvent.click(screen.getByRole('checkbox', { name: 'com_ui_run_code' }));
    expect(onDecide).toHaveBeenLastCalledWith(
      'approve',
      expect.objectContaining({ lifetimeHours: 168, tools: ['execute_code'] }),
    );
  });

  it('names a whole server as such, and counts nothing', async () => {
    const whole = 'sys__all__sys_mcp_github';
    mockOffer.mockReturnValue(
      view({ tools: { offered: [whole], allowed: [], servers: ['github'] } }),
    );
    showSchedule({ needs: { tools: [READ] } });
    expect(screen.getByText('com_ui_events_server_later:github')).toBeInTheDocument();
    await userEvent.click(button(/^com_ui_schedule_with_these/));
    expect(onDecide).toHaveBeenLastCalledWith(
      'approve',
      expect.objectContaining({ tools: [whole] }),
    );
  });

  it('allows the tools of a declared server under its name, and starts the list with them', async () => {
    mockOffer.mockReturnValue(
      view({
        targets: [target('crm', ['lookup', 'send'])],
        tools: { offered: ['web_search'], allowed: [], servers: ['crm'] },
      }),
    );
    showSchedule({ needs: { tools: ['lookup_mcp_crm', 'web_search'] } });
    await userEvent.click(button('com_ui_schedule_with:2'));
    expect(onDecide).toHaveBeenLastCalledWith(
      'approve',
      expect.objectContaining({ allow: { crm: ['lookup'] }, tools: ['web_search'] }),
    );
    await userEvent.click(button('com_ui_events_notice_choose'));
    expect(screen.getByRole('checkbox', { name: 'lookup' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'send' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('checkbox', { name: 'send' }));
    expect(onDecide).toHaveBeenLastCalledWith(
      'approve',
      expect.objectContaining({ allow: { crm: ['lookup', 'send'] }, tools: ['web_search'] }),
    );
  });

  it.each([
    ['at', { at: 'not-a-date' }],
    ['from', { cron: '0 9 * * *', maxRuns: 3, from: 'not-a-date' }],
    ['until', { cron: '0 9 * * *', until: 'not-a-date' }],
    ['a number of minutes past the calendar', { minutes: 1e15 }],
  ])('still asks where it cannot read %s', (_name, time) => {
    showSchedule({ needs, ...time });
    expect(answers()[0]).toBe('com_ui_schedule_with:2');
    expect(screen.getByText(/^com_ui_access_until:.*\d:\d\d/)).toBeInTheDocument();
  });

  it('finds a declared server by the name its tools are called by', async () => {
    mockOffer.mockReturnValue(
      view({
        targets: [target('My Server', ['lookup', 'send'])],
        tools: { offered: [], allowed: [], servers: ['My Server'] },
      }),
    );
    showSchedule({ needs: { tools: ['lookup_mcp_My_Server'] } });
    expect(screen.queryByText(/^com_ui_access_absent/)).toBeNull();
    await userEvent.click(button('com_ui_schedule_with:1'));
    expect(onDecide).toHaveBeenLastCalledWith(
      'approve',
      expect.objectContaining({ allow: { 'My Server': ['lookup'] }, tools: [] }),
    );
  });

  it('says which server nobody can allow here', () => {
    mockOffer.mockReturnValue(
      view({ tools: { ...view().tools, servers: ['github', 'warehouse'] } }),
    );
    showSchedule();
    expect(screen.getByText('com_ui_schedule_blocked:warehouse')).toBeInTheDocument();
  });
});
