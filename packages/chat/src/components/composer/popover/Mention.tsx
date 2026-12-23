import { useState, useRef, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { DEFAULT_COMPOSER_TRIGGERS } from 'librechat-data-provider';
import type { KeyboardEvent, MutableRefObject } from 'react';
import type { ChatMentionSource, MentionRow } from '../../../react/mentions';
import type { CommandDismissReason, CommandRow } from './Command';
import { insertTextAtCursor, removeCharIfLast } from '../../../core/textarea';
import { createMentionSearch } from '../../../react/mentions';
import useInitPopoverInput from '../../../react/popover';
import CommandPopover from './Command';

export interface MentionPopoverProps {
  textAreaRef: MutableRefObject<HTMLTextAreaElement | null>;
  /** The character that opened the popover. */
  commandChar?: string;
  /** Whether the picker switches models or adds a parallel response. */
  mode?: 'mention' | 'add-convo';
  /** Localized placeholder for the search field. */
  placeholder: string;
  /** What the popover searches, in one list without headings. Keep the array itself from render to
   *  render: a new one is searched again. */
  sources: readonly ChatMentionSource[];
  /** The source of this id as it is now, for a list that a pick opened. It is asked again when the
   *  function changes, so keep it until what it reads does. Returning nothing means the source is
   *  gone, and `sources` are listed again. Without it an opened source stays as the pick made it. */
  resolve?: (id: string) => ChatMentionSource | undefined;
  /** More options are on their way, though the sources have answered. */
  isLoading?: boolean;
  /** Hides the popover. */
  onClose: () => void;
}

type Row = CommandRow & { row: MentionRow };

/** The `@` (and `+`) popover at the start of a message: a search field over what the sources offer.
 *  An option that opens another source lists that one in place. */
export default function MentionPopover({
  textAreaRef,
  mode,
  commandChar = mode !== 'add-convo'
    ? DEFAULT_COMPOSER_TRIGGERS.modelSwitch
    : DEFAULT_COMPOSER_TRIGGERS.parallelResponse,
  placeholder,
  sources,
  resolve,
  isLoading = false,
  onClose,
}: MentionPopoverProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [searchValue, setSearchValue] = useState('');
  const [opened, setOpened] = useState<ChatMentionSource>();
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [search] = useState(createMentionSearch);
  const { rows, pending } = useSyncExternalStore(
    search.subscribe,
    search.getResults,
    search.getResults,
  );
  /* A pick builds its source from the data of that moment, and more may have arrived since. */
  const current = useMemo(
    () => opened && (resolve ? resolve(opened.id) : opened),
    [opened, resolve],
  );
  if (opened && !current) {
    setOpened(undefined);
    setActiveIndex(0);
  }
  const listed = useMemo(() => (current ? [current] : sources), [current, sources]);
  /* A change the reader makes is asked for with it, so it is drawn once. */
  const lookFor = (query: string) => {
    setSearchValue(query);
    search.ask(listed, query);
  };
  useLayoutEffect(() => search.ask(listed, searchValue), [search, listed, searchValue]);
  useEffect(() => search.close, [search]);

  const matches = useMemo(
    () =>
      rows.map(
        (row): Row => ({ row, label: row.option.label, description: row.option.description }),
      ),
    [rows],
  );

  const initInputRef = useInitPopoverInput({
    inputRef,
    textAreaRef,
    commandChar,
    setSearchValue,
    setOpen,
  });

  const handleSelect = ({ row: { source, option } }: Row, e?: KeyboardEvent<HTMLInputElement>) => {
    const picked = source.pick(option);
    const next = picked && 'open' in picked ? picked.open : undefined;
    if (next || e?.key === 'Enter') {
      e?.preventDefault();
    }
    setSearchValue('');
    if (next) {
      setOpened(next);
      setActiveIndex(0);
      inputRef.current?.focus();
      return;
    }
    setOpen(false);
    onClose();
    const textarea = textAreaRef.current;
    if (!textarea) {
      return;
    }
    removeCharIfLast(textarea, commandChar);
    if (picked && 'insert' in picked) {
      e?.preventDefault();
      insertTextAtCursor(textarea, `${picked.insert} `);
    }
  };

  const handleDismiss = (reason: CommandDismissReason, e?: KeyboardEvent<HTMLInputElement>) => {
    if (reason === 'commit') {
      e?.preventDefault();
    }
    setOpen(false);
    onClose();
    if (reason !== 'blur') {
      textAreaRef.current?.focus();
    }
  };

  return (
    <CommandPopover
      type={mode ?? (commandChar === '@' ? 'mention' : 'add-convo')}
      placeholder={placeholder}
      inputRef={initInputRef}
      searchValue={searchValue}
      onSearchChange={lookFor}
      open={open}
      onOpen={() => setOpen(true)}
      matches={matches}
      renderIcon={({ row }) => row.source.icon?.(row.option)}
      activeIndex={activeIndex}
      onActiveIndexChange={setActiveIndex}
      isLoading={isLoading || pending}
      onSelect={handleSelect}
      onDismiss={handleDismiss}
    />
  );
}
