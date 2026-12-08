import { fireEvent, render, screen } from '@testing-library/react';
import type { TUserMemory } from 'librechat-data-provider';
import MemoryCard from '../MemoryCard';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../MemoryCardActions', () => ({
  __esModule: true,
  default: () => <div data-testid="memory-actions" />,
}));

describe('MemoryCard', () => {
  it('caps long agent badges, normalizes blank keys, and avoids native title attributes', () => {
    const longAgentName = 'Benachrichtigungseinstellungen — Senior Product Design Engineer';
    const { container } = render(
      <MemoryCard
        memory={
          {
            key: '   ',
            value: 'Keep responses concise and structured.',
            agentId: 'agent-1',
            agentName: longAgentName,
            updated_at: '2026-12-03T12:00:00.000Z',
          } as TUserMemory
        }
        hasUpdateAccess={true}
      />,
    );

    const keyEl = screen.getByText('com_ui_memory');
    expect(keyEl).toHaveClass('min-w-0', 'truncate');

    const badgeText = screen.getByText(longAgentName);
    const chip = badgeText.parentElement;
    expect(chip).toHaveClass('max-w-[45%]', 'shrink-0');
    expect(screen.getByTestId('memory-actions').parentElement).toHaveClass('shrink-0');
    expect(container.querySelectorAll('[title]')).toHaveLength(0);
  });

  it('falls back from blank agentName to agentId and exposes full agent badge copy via TooltipAnchor', async () => {
    render(
      <MemoryCard
        memory={
          {
            key: 'preferred_language',
            value: 'TypeScript',
            agentId: 'agent-fallback-id',
            agentName: '   ',
            updated_at: '2026-12-03T12:00:00.000Z',
          } as TUserMemory
        }
        hasUpdateAccess={false}
      />,
    );

    expect(screen.queryByTestId('memory-actions')).toBeNull();
    const badge = screen.getByText('agent-fallback-id').parentElement!;
    fireEvent.mouseEnter(badge);
    fireEvent.mouseMove(badge, { screenX: 20, screenY: 20 });
    expect(await screen.findByRole('tooltip', undefined, { timeout: 3000 })).toHaveTextContent(
      'com_ui_memory_agent_badge: agent-fallback-id',
    );
  });
});
