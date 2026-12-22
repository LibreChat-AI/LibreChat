import { render, screen, waitFor } from '@testing-library/react';
import { FilterInput } from './FilterInput';
import Spinner from '~/svgs/Spinner';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: { count?: number }) =>
    options?.count === undefined ? key : `${key}:${options.count}`,
}));

describe('screen reader statuses', () => {
  test('a labelled spinner says its label through a status region that starts empty', async () => {
    render(<Spinner aria-label="Saving..." />);

    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saving...'));
  });

  test('a search field says how many results the typed search left', async () => {
    const field = (value: string, resultCount?: number) => (
      <FilterInput
        inputId="filter"
        label="Filter"
        value={value}
        onChange={() => undefined}
        resultCount={resultCount}
      />
    );
    const { rerender } = render(field('', 3));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    rerender(field('rep', 2));

    await waitFor(
      () => expect(screen.getByRole('status')).toHaveTextContent('com_ui_results_found:2'),
      { timeout: 2000 },
    );
  });
});
