import { QueryKeys } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TSkillRevisionSummary } from 'librechat-data-provider';
import Held from '../Held';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const revision = (_id: string, held?: string) =>
  ({ _id, skillId: 'abc', actor: 'agent', held }) as unknown as TSkillRevisionSummary;

function mount(revisions: TSkillRevisionSummary[]) {
  const client = new QueryClient({
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData([QueryKeys.skillRevisions, 'abc'], { revisions });
  return render(
    <QueryClientProvider client={client}>
      <Held skillId="abc" />
    </QueryClientProvider>,
  );
}

describe('Held', () => {
  it('lists the reason of each held edit, with a fallback for a code it does not know', () => {
    mount([revision('1', 'tainted'), revision('2'), revision('3', 'newer_code')]);
    expect(screen.getByText('com_ui_skill_held_tainted')).toBeInTheDocument();
    expect(screen.getByText('com_ui_skill_held_fallback')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('shows nothing when no recent edit was held', () => {
    const { container } = mount([revision('1')]);
    expect(container).toBeEmptyDOMElement();
  });
});
