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
function Card({ subscribe }: { subscribe: Partial<FollowChoiceProps['subscribe']> }) {
  const [choice, setChoice] = useState<Pick<FollowChoiceProps, 'active' | 'access'>>({
    active: null,
  });
  return (
    <MemoryRouter>
      <FollowChoice
        {...choice}
        agent="Lia"
        disabled={false}
        allowed={['approve', 'reject', 'respond']}
        subscribe={{ item: 'acme/widget#42', agentId: 'agent_1', days: 7, ...subscribe }}
        onDecide={(active, access) => {
          onDecide(active, access);
          setChoice({ active, access });
        }}
      />
    </MemoryRouter>
  );
}
const show = (subscribe: Partial<FollowChoiceProps['subscribe']> = {}) =>
  render(<Card subscribe={subscribe} />);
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
  expect(onDecide).toHaveBeenLastCalledWith('approve', 'keep');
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
