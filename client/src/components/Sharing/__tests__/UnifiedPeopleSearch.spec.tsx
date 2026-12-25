import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { PrincipalType } from 'librechat-data-provider';
import type { TPrincipalSearchResult } from 'librechat-data-provider';
import UnifiedPeopleSearch from '../PeoplePicker/UnifiedPeopleSearch';

const group = (overrides: Partial<TPrincipalSearchResult>): TPrincipalSearchResult => ({
  type: PrincipalType.GROUP,
  name: 'Design',
  email: 'design@example.test',
  source: 'local',
  ...overrides,
});

const mockResults: TPrincipalSearchResult[] = [
  group({ id: 'g-1', idOnTheSource: 'g-1' }),
  group({ source: 'entra', idOnTheSource: 'directory-1' }),
  group({ id: 'g-2', idOnTheSource: 'g-2', name: 'Design Ops', email: 'ops@example.test' }),
];

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
const mockRefetch = jest.fn();
let mockFailed = false;

jest.mock('librechat-data-provider/react-query', () => ({
  useSearchPrincipalsQuery: () => ({
    data: mockFailed ? undefined : { results: mockResults },
    isLoading: false,
    isError: mockFailed,
    error: mockFailed ? new Error('HTTP 500') : null,
    refetch: mockRefetch,
  }),
}));

afterEach(() => {
  mockFailed = false;
});

test('names two groups with one name and address by their source, and others by address', async () => {
  const onAddPeople = jest.fn();
  render(<UnifiedPeopleSearch onAddPeople={onAddPeople} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole('combobox'));

  const names = (await screen.findAllByRole('option')).map((option) => option.textContent);
  expect(names).toEqual([
    'Designgroup (local)com_ui_group',
    'Designgroup (entra)com_ui_group',
    'Design Opsops@example.testcom_ui_group',
  ]);

  await user.click(screen.getByRole('option', { name: /group \(entra\)/ }));
  expect(onAddPeople).toHaveBeenCalledWith([
    expect.objectContaining({ source: 'entra', idOnTheSource: 'directory-1' }),
  ]);
});

test('says a failed search failed instead of finding nobody, and searches again on request', async () => {
  mockFailed = true;
  render(<UnifiedPeopleSearch onAddPeople={jest.fn()} />);
  const user = userEvent.setup();
  await user.type(screen.getByRole('combobox'), 'des');

  expect(await screen.findByText('com_ui_search_error')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_no_results_found')).not.toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
  expect(mockRefetch).toHaveBeenCalled();
  expect(screen.getByRole('combobox')).toHaveFocus();
});
