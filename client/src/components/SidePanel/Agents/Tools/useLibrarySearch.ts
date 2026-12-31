import { useRef, useState } from 'react';

/** The dialog handles Escape before FilterInput sees the key. Clear the active search first. */
export default function useLibrarySearch() {
  const [search, setSearch] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  function onEscapeKeyDown(event: KeyboardEvent) {
    if (search && searchRef.current === document.activeElement) {
      event.preventDefault();
      setSearch('');
    }
  }
  return { search, setSearch, searchRef, onEscapeKeyDown };
}
