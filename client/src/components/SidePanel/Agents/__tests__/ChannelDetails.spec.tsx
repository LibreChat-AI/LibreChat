import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { AgentChannel } from 'librechat-data-provider';
import { ChannelDetails, ChannelHeaderIcon } from '../ChannelDetails';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const active: AgentChannel = {
  revision: 'revision-1',
  channelId: 'channel-1',
  agentId: 'agent-1',
  createdBy: 'admin-1',
  type: 'slack',
  status: 'active',
  credentialMode: 'per_user',
  slack: { teamId: 'T1', appId: 'A1', botUserId: 'U1' },
};

/** The value shown beside a label in the details list. */
function value(label: string): string | null | undefined {
  return screen.getByText(label).nextElementSibling?.textContent;
}

describe('ChannelDetails activity', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-17T23:30:00Z') });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('says that nothing has been reported for a new active connection', () => {
    render(<ChannelDetails channel={active} />);
    expect(value('com_ui_channels_gateway_started')).toBe('com_ui_channels_gateway_not_started');
    expect(value('com_ui_channels_last_message')).toBe('com_ui_channels_no_messages');
  });

  it('shows when the gateway last started and when the newest message arrived', () => {
    render(
      <ChannelDetails
        channel={{
          ...active,
          gatewayStartedAt: Date.parse('2026-12-17T23:19:00Z'),
          lastMessageAt: Date.parse('2026-12-17T23:25:00Z'),
        }}
      />,
    );
    expect(value('com_ui_channels_gateway_started')).toBe('11m ago');
    expect(value('com_ui_channels_last_message')).toBe('5m ago');
    expect(screen.queryByText(/connected/i)).not.toBeInTheDocument();
  });

  it('shows no gateway start for a shared-workspace connection, which has no gateway of its own', () => {
    render(
      <ChannelDetails
        channel={{ ...active, workspaceId: 'workspace-1', lastMessageAt: Date.now() }}
      />,
    );
    expect(screen.queryByText('com_ui_channels_gateway_started')).not.toBeInTheDocument();
    expect(value('com_ui_channels_last_message')).toBe('this minute');
  });

  it('shows neither row for a connection waiting for install, and keeps a past message when disabled', () => {
    const { rerender } = render(
      <ChannelDetails channel={{ ...active, status: 'pending_install' }} />,
    );
    expect(screen.queryByText('com_ui_channels_gateway_started')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_channels_last_message')).not.toBeInTheDocument();
    rerender(
      <ChannelDetails
        channel={{
          ...active,
          status: 'disabled',
          gatewayStartedAt: Date.now(),
          lastMessageAt: Date.parse('2026-12-17T21:30:00Z'),
        }}
      />,
    );
    expect(screen.queryByText('com_ui_channels_gateway_started')).not.toBeInTheDocument();
    expect(value('com_ui_channels_last_message')).toBe('2h ago');
  });

  it('asks its owner for fresh activity each time the details open', () => {
    const onOpen = jest.fn();
    render(<ChannelHeaderIcon channel={active} onOpen={onOpen} />);
    const trigger = screen.getByRole('button', { name: 'com_ui_channels_connection_details' });
    fireEvent.pointerEnter(trigger, { pointerType: 'mouse' });
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByText('com_ui_channels_last_message')).toBeInTheDocument();
  });
});
