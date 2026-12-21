/**
 * @jest-environment jsdom
 */
import { act, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { ClickHouseQueryActionsProps } from '../types';
import type { LazyImport } from '../../../react/lazy';
import type { ContentProps } from '../Content';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { LazyImportProvider } from '../../../react/lazy';
import { initEnglish } from '../../../__fixtures__/i18n';
import { ClickHouseToolCard } from '../Card';

jest.mock('../Content', () => ({
  __esModule: true,
  default: ({ output }: ContentProps) => {
    if (output === 'bad rows') {
      throw new Error('cannot draw');
    }
    return <div data-testid="content">{output}</div>;
  },
}));

beforeAll(initEnglish);
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

const Open = ({ query }: ClickHouseQueryActionsProps) => <button type="button">{query}</button>;
const onBoundaryError = jest.fn();
/** The next load fails while this is set. */
let offline = false;
let loads = 0;
const load: LazyImport = (run) => {
  loads += 1;
  return offline ? Promise.reject(new Error('chunk is gone')) : run();
};

const card = (output: string): ReactElement => (
  <MessagePartsHostProvider host={createMessagePartsHost({ onBoundaryError })}>
    <LazyImportProvider value={load}>
      <ClickHouseToolCard
        name="run_query"
        args='{"query":"SELECT 1"}'
        output={output}
        queryActions={Open}
      />
    </LazyImportProvider>
  </MessagePartsHostProvider>
);

/* In the order a page meets them: the module keeps what it has loaded. */
it('says it is loading and shows the plain output when the load fails', async () => {
  offline = true;
  const { rerender } = render(card('plain words'));
  expect(screen.getByText('Loading...')).toBeInTheDocument();
  await act(async () => Promise.resolve());
  expect(screen.getByText('plain words')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'SELECT 1' })).toBeInTheDocument();
  expect(onBoundaryError).toHaveBeenCalledWith(
    'clickhouse',
    expect.objectContaining({ message: 'chunk is gone' }),
  );

  offline = false;
  rerender(card('more words'));
  expect(await screen.findByTestId('content')).toHaveTextContent('more words');
  expect(loads).toBe(2);
});

it('loads once for every card, and shows the plain output of one that cannot be drawn', async () => {
  loads = 0;
  const { rerender } = render(card('bad rows'));
  expect(await screen.findByText('bad rows')).toBeInTheDocument();
  expect(screen.queryByTestId('content')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'SELECT 1' })).toBeInTheDocument();

  rerender(card('good rows'));
  expect(screen.getByTestId('content')).toHaveTextContent('good rows');
  expect(loads).toBe(0);
});
