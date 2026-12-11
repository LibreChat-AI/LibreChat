import React, { useState, useEffect, useCallback, useRef } from 'react';
import { FilterInput } from '@librechat/client';
import { useDebounce, useLocalize } from '~/hooks';

/**
 * Props for the SearchBar component
 */
interface SearchBarProps {
  /** Current search query value */
  value: string;
  /** Callback fired when the search query changes */
  onSearch: (query: string) => void;
  /**
   * Additional CSS classes for the wrapper. The component carries no width cap of
   * its own, so the caller owns sizing (e.g. `max-w-[420px]` in a toolbar row).
   */
  className?: string;
  /** Placeholder and accessible name; defaults to the agents copy. */
  label?: string;
  /** What a screen reader hears about the search, when it is not the agents one. */
  instructions?: string;
}

/**
 * SearchBar - Component for searching agents with debounced input
 *
 * Provides a search input with clear button and debounced search functionality.
 * Includes proper ARIA attributes for accessibility and visual indicators.
 * Uses 300ms debounce delay to prevent excessive API calls during typing.
 */
const SearchBar: React.FC<SearchBarProps> = ({
  value,
  onSearch,
  className = '',
  label,
  instructions,
}) => {
  const localize = useLocalize();
  const [searchTerm, setSearchTerm] = useState(value);
  const [syncedValue, setSyncedValue] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);

  /* Adopt a search changed from outside (a Clear button, browser history) during render.
     Done in an effect, the debounce below would still hold the old text in that pass and
     write it straight back. */
  if (value !== syncedValue) {
    setSyncedValue(value);
    setSearchTerm(value);
  }

  // Debounced search value (300ms delay)
  const debouncedSearchTerm = useDebounce(searchTerm, 300);

  // Trigger search when debounced value changes
  useEffect(() => {
    // Only trigger search if the debounced value matches current searchTerm
    // This prevents stale debounced values from triggering after clear
    if (debouncedSearchTerm !== value && debouncedSearchTerm === searchTerm) {
      onSearch(debouncedSearchTerm);
    }
  }, [debouncedSearchTerm, onSearch, value, searchTerm]);

  /**
   * Handle search input changes
   *
   * @param e - Input change event
   */
  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSearchTerm(e.target.value);
  };

  /**
   * Clear the search input and reset results
   */
  const handleClear = useCallback(() => {
    // Immediately call parent onSearch to clear the URL parameter
    onSearch('');
    // Also clear local state
    setSearchTerm('');
    inputRef.current?.focus();
  }, [onSearch]);

  return (
    <div className={`relative w-full ${className}`} role="search">
      <FilterInput
        inputId="agent-search"
        label={label ?? localize('com_agents_search_aria')}
        type="text"
        ref={inputRef}
        value={searchTerm}
        onChange={handleChange}
        containerClassName="min-w-0 w-full"
        className="focus-visible:ring-text-primary min-w-0 focus-visible:ring-2 focus-visible:ring-inset"
        onClear={handleClear}
        aria-describedby="search-instructions search-results-count"
        autoComplete="off"
        spellCheck="false"
      />

      {/* Hidden instructions for screen readers */}
      <div id="search-instructions" className="sr-only">
        {instructions ?? localize('com_agents_search_instructions')}
      </div>
    </div>
  );
};

export default SearchBar;
