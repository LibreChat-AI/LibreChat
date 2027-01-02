import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import SearchBar from '../SearchBar';

// Mock hooks
jest.mock('~/hooks', () => ({
  useDebounce: (value: string) => value, // Return value immediately for testing
  useLocalize: () => (key: string) => key,
}));

describe('SearchBar', () => {
  const mockOnSearch = jest.fn();
  const user = userEvent.setup();

  beforeEach(() => {
    mockOnSearch.mockClear();
  });

  it('names the field by what it searches, as its placeholder', () => {
    render(<SearchBar value="" onSearch={mockOnSearch} />);
    expect(screen.getByRole('textbox', { name: 'com_agents_search_aria' })).toHaveAttribute(
      'placeholder',
      'com_agents_search_aria',
    );
  });

  it('calls onSearch when user types', async () => {
    render(<SearchBar value="" onSearch={mockOnSearch} />);

    const input = screen.getByRole('textbox');
    await user.type(input, 'test');

    // Should call onSearch for each character due to debounce mock
    expect(mockOnSearch).toHaveBeenCalled();
  });

  it('does not show clear button when text is empty', () => {
    render(<SearchBar value="" onSearch={mockOnSearch} />);

    const clearButton = screen.queryByRole('button', { name: 'Clear search' });
    expect(clearButton).not.toBeInTheDocument();
  });

  it('clears search when clear button is clicked', async () => {
    render(<SearchBar value="test" onSearch={mockOnSearch} />);

    const input = screen.getByRole('textbox');
    const clearButton = screen.getByRole('button', { name: 'Clear search' });

    // Verify initial state
    expect(input).toHaveValue('test');

    await user.click(clearButton);

    // Verify onSearch is called and input is cleared
    expect(mockOnSearch).toHaveBeenCalledWith('');
    expect(input).toHaveValue('');
  });

  it('keeps the space typed between two words when the page trims the search', async () => {
    const Page = () => {
      const [q, setQ] = React.useState('');
      return <SearchBar value={q} onSearch={(next) => setQ(next.trim())} />;
    };
    render(<Page />);
    const input = screen.getByRole('textbox');
    /* A pause after a word hands the word and its space over together. */
    await user.click(input);
    await user.paste('Invoice ');
    expect(input).toHaveValue('Invoice ');
    await user.type(input, 'Plus');
    expect(input).toHaveValue('Invoice Plus');
  });

  it('updates internal state when value prop changes', () => {
    const { rerender } = render(<SearchBar value="initial" onSearch={mockOnSearch} />);

    expect(screen.getByDisplayValue('initial')).toBeInTheDocument();

    rerender(<SearchBar value="updated" onSearch={mockOnSearch} />);

    expect(screen.getByDisplayValue('updated')).toBeInTheDocument();
  });

  it('prevents form submission on clear button click', async () => {
    const handleSubmit = jest.fn();

    render(
      <form onSubmit={handleSubmit}>
        <SearchBar value="test" onSearch={mockOnSearch} />
      </form>,
    );

    const clearButton = screen.getByRole('button', { name: 'Clear search' });
    await user.click(clearButton);

    expect(handleSubmit).not.toHaveBeenCalled();
  });

  it('maintains focus after clear button click', async () => {
    render(<SearchBar value="test" onSearch={mockOnSearch} />);

    const input = screen.getByRole('textbox');
    const clearButton = screen.getByRole('button', { name: 'Clear search' });

    input.focus();
    await user.click(clearButton);

    expect(input).toHaveFocus();
  });

  it('does not send the old text back when the search is cleared from outside', () => {
    const { rerender } = render(<SearchBar value="abc" onSearch={mockOnSearch} />);
    rerender(<SearchBar value="" onSearch={mockOnSearch} />);
    expect(mockOnSearch).not.toHaveBeenCalledWith('abc');
    expect(screen.getByRole('textbox')).toHaveValue('');
  });
});
