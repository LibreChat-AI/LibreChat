import { useState, useRef, useMemo, useEffect } from 'react';
import { useCombobox } from '@librechat/client';
import { EModelEndpoint, getEndpointField, getModelLabel } from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import type { KeyboardEvent, MutableRefObject } from 'react';
import type { CommandOption, CommandDismissReason } from './Command';
import { removeCharIfLast } from '../../../core/textarea';
import useInitPopoverInput from '../../../react/popover';
import CommandPopover from './Command';

export interface MentionPopoverProps {
  textAreaRef: MutableRefObject<HTMLTextAreaElement | null>;
  /** The character that opened the popover; `+` adds a conversation instead of switching. */
  commandChar?: string;
  /** Localized placeholder for the search field. */
  placeholder: string;
  options: CommandOption[];
  isLoading: boolean;
  /** Options listed after picking the Agents endpoint. */
  agentsList?: CommandOption[] | null;
  /** Model names by endpoint, listed after picking any other endpoint. */
  modelsConfig?: Record<string, string[]> | null;
  /** Endpoint configuration, read for custom endpoint modelLabels. */
  endpointsConfig?: TEndpointsConfig | null;
  /** A final pick: a model, preset, spec or agent. */
  onSelectMention: (option: CommandOption) => void;
  /** Hides the popover. */
  onClose: () => void;
}

/** The `@` (and `+`) popover: endpoints drill into their agents or models, and any
 *  other pick switches the conversation through `onSelectMention`. */
export default function MentionPopover({
  textAreaRef,
  commandChar = '@',
  placeholder,
  options,
  isLoading,
  agentsList,
  modelsConfig,
  endpointsConfig,
  onSelectMention,
  onClose,
}: MentionPopoverProps): React.JSX.Element {
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const inputOptions = useMemo(() => {
    if (endpoint == null) {
      return options;
    }
    if (endpoint === EModelEndpoint.agents) {
      return agentsList ?? [];
    }
    const labels = getEndpointField(endpointsConfig, endpoint, 'modelLabels');
    return (modelsConfig?.[endpoint] ?? []).map((model) => ({
      value: model,
      label: getModelLabel(labels, model) ?? model,
      endpoint,
      type: 'model',
    }));
  }, [endpoint, options, agentsList, modelsConfig, endpointsConfig]);

  const { open, setOpen, searchValue, setSearchValue, matches } = useCombobox({
    value: '',
    options: inputOptions,
  });

  const initInputRef = useInitPopoverInput({
    inputRef,
    textAreaRef,
    commandChar,
    setSearchValue,
    setOpen,
  });

  useEffect(() => {
    if (!open) {
      setEndpoint(null);
      setActiveIndex(0);
    }
  }, [open]);

  const handleSelect = (mention: CommandOption, e?: KeyboardEvent<HTMLInputElement>) => {
    if (mention.type === 'endpoint' || e?.key === 'Enter') {
      e?.preventDefault();
    }
    if (mention.type === 'endpoint') {
      setSearchValue('');
      setEndpoint(mention.value);
      setActiveIndex(0);
      inputRef.current?.focus();
      return;
    }
    setSearchValue('');
    setOpen(false);
    onClose();
    onSelectMention(mention);
    if (textAreaRef.current) {
      removeCharIfLast(textAreaRef.current, commandChar);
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
      type={commandChar !== '@' ? 'add-convo' : 'mention'}
      placeholder={placeholder}
      inputRef={initInputRef}
      searchValue={searchValue}
      onSearchChange={setSearchValue}
      open={open}
      onOpen={() => setOpen(true)}
      matches={matches as CommandOption[]}
      activeIndex={activeIndex}
      onActiveIndexChange={setActiveIndex}
      isLoading={isLoading}
      onSelect={handleSelect}
      onDismiss={handleDismiss}
    />
  );
}
