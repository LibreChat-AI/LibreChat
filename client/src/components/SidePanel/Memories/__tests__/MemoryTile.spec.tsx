import { render, screen } from '@testing-library/react';
import type { TUserMemory } from 'librechat-data-provider';
import MemoryTile from '../MemoryTile';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));
jest.mock('../MemoryCardActions', () => ({ __esModule: true, default: () => null }));
jest.mock('../MemoryCard', () => ({ formatDate: () => 'today' }));

const value = 'A long remembered preference that runs well past the two lines a tile shows.';

describe('MemoryTile', () => {
  it('keeps the whole value readable for someone who cannot edit it', () => {
    render(
      <MemoryTile
        memory={{ key: 'style', value, updated_at: '2026-01-01' } as unknown as TUserMemory}
        hasUpdateAccess={false}
      />,
    );
    expect(screen.getByText(value)).toHaveAttribute('title', value);
  });

  it('shows the agent a memory belongs to beside its date, not in the title row', () => {
    render(
      <MemoryTile
        memory={
          {
            key: 'style',
            value,
            agentId: 'a1',
            agentName: 'Lia',
            updated_at: '2026-01-01',
          } as unknown as TUserMemory
        }
        hasUpdateAccess={false}
      />,
    );
    expect(screen.getByText('today').parentElement).toContainElement(screen.getByText('Lia'));
  });
});
