import React, { memo, useRef, useMemo, useState, useCallback } from 'react';
import * as Ariakit from '@ariakit/react';
import { Mic, Check, Square, ChevronDown } from 'lucide-react';
import { ComposerTool as Tool } from '@librechat/chat/components';
import { useElementSize, useElementSizeSelect } from '@librechat/chat/react';
import { IconButton, TooltipAnchor, SendIcon, useMenuEscape } from '@librechat/client';
import type { TConversation, EModelEndpoint, EndpointFileConfig } from 'librechat-data-provider';
import type { PaletteEntry, PaletteMode } from '~/hooks/Input/usePaletteEntries';
import type { Dictation } from '~/hooks/Input/useDictation';
import type { ExtendedFile, FileSetter } from '~/common';
import { SERVERS_KEY, ServersChip, ServersCatalog, useServersEntry } from './Servers';
import usePaletteEntries from '~/hooks/Input/usePaletteEntries';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import useToolFavorites from '~/hooks/Input/useToolFavorites';
import useChipWidths from '~/hooks/Input/useChipWidths';
import { useBadgeRowContext } from '~/Providers';
import TokenUsage from '../TokenUsage';
import { useLocalize } from '~/hooks';
import Thinking from './Thinking';
import Palette from '../Palette';
import { cn } from '~/utils';

/** Stable identity so the memo below is not defeated when tools are hidden. */
const EMPTY_ENTRIES: PaletteEntry[] = [];

/** Matches the rows' `gap-1.5`, which the split arithmetic has to account for. */
const CHIP_GAP = 6;
/**
 * Whether every chip fits on the button row beside the `+` and the controls.
 *
 * All or nothing: chips share that row only while they are few enough to need
 * no row of their own. Once they do not fit they all move to a row above, so
 * the buttons keep a row of their own rather than being crowded by whichever
 * two or three chips happened to be left over.
 */
export function chipsFitInline<T extends { key: string }>(
  entries: T[],
  widths: Record<string, number>,
  capacity: number,
): boolean {
  if (entries.length === 0) {
    return true;
  }
  if (capacity <= 0) {
    return false;
  }
  let used = 0;
  for (const entry of entries) {
    const width = widths[entry.key];
    /* Before the first measuring pass nothing is known, so everything stays on
       one row, the same unmeasured state the packing order starts from. */
    if (width == null) {
      return true;
    }
    used += width + (used > 0 ? CHIP_GAP : 0);
    if (used > capacity) {
      return false;
    }
  }
  return true;
}

export function formatElapsed(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Named sub-modes stay on the chip (Artifacts, MCP). Icon-only actions such
 *  as web-search Configure belong on the palette row, not behind a chevron. */
export function chipMenuModes(modes?: PaletteMode[]) {
  return modes?.filter((mode) => mode.icon == null) ?? [];
}

/** Projects palette state into bar chips: pinned shortcuts first, then unpinned active tools. */
export function projectBarEntries(entries: PaletteEntry[]): PaletteEntry[] {
  const pinned: PaletteEntry[] = [];
  const active: PaletteEntry[] = [];
  for (const entry of entries) {
    if (entry.section === 'skill') {
      continue;
    }
    if (entry.pinned) {
      pinned.push(entry);
    } else if (entry.active) {
      active.push(entry);
    }
  }
  return [...pinned, ...active];
}

interface RoundButtonProps {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  primary?: boolean;
  disabled?: boolean;
  /** Why the control cannot work here. A disabled button gets no pointer events, so the
   *  reason rides on a focusable wrapper that can still show a tooltip. */
  unavailable?: string | null;
}

function RoundButton({
  label,
  onClick,
  children,
  primary = false,
  disabled = false,
  unavailable = null,
}: RoundButtonProps) {
  const button = (
    <IconButton
      label={label}
      size="md"
      shape="composer"
      variant={primary ? 'primary' : 'ghost'}
      onClick={onClick}
      disabled={disabled || unavailable != null}
    >
      {/* IconButton owns its own text color; this fills the button so the
          icon (currentColor) starts muted and brightens on hover, without
          restyling the primitive itself. */}
      <span
        className={cn(
          'flex h-full w-full items-center justify-center',
          !primary && 'text-text-secondary hover:text-text-primary transition-colors',
        )}
      >
        {children}
      </span>
    </IconButton>
  );
  if (unavailable != null) {
    return (
      <TooltipAnchor
        description={unavailable}
        className="cursor-default"
        render={
          <span
            role="group"
            tabIndex={0}
            aria-label={`${label}: ${unavailable}`}
            className="inline-flex"
          />
        }
      >
        {button}
      </TooltipAnchor>
    );
  }
  return <TooltipAnchor description={label} disabled={disabled} render={button} />;
}

/**
 * Sub-mode switch carried on the chip itself, so Artifacts' generation mode can
 * be changed without reopening the palette. Real menu items, unlike the
 * pointer-only pills inside the palette's `option` rows.
 */
interface ChipModesProps {
  modes: PaletteMode[];
}

export function ChipModes({ modes }: ChipModesProps) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const active = modes.find((mode) => mode.active);
  const menu = Ariakit.useMenuStore({ open, setOpen, placement: 'bottom' });
  const handleEscape = useMenuEscape(menu);

  return (
    <Ariakit.MenuProvider store={menu}>
      <Ariakit.MenuButton
        aria-label={
          active != null
            ? localize('com_ui_mode_value', { 0: active.label })
            : localize('com_ui_mode')
        }
        onClick={(e) => e.stopPropagation()}
        className="bg-accent-primary/15 text-accent-primary-hover hover:bg-accent-primary/25 aria-expanded:bg-accent-primary/25 border-accent-primary/25 rounded-e-theme-control focus-visible:ring-text-primary flex shrink-0 items-center gap-0.5 border-s px-2 text-xs transition-colors focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset"
      >
        {active != null && <span className="max-w-[7rem] truncate">{active.label}</span>}
        <ChevronDown
          className={cn('animate-composer-icon size-3 shrink-0 opacity-70', open && '-rotate-180')}
          aria-hidden="true"
        />
      </Ariakit.MenuButton>
      {/* Same entrance as the palette and the thinking popup, and the same
          anchored origin, so it grows out of the chip in whichever direction it
          ends up opening. */}
      <Ariakit.Menu
        portal
        gutter={6}
        hideOnEscape={handleEscape}
        unmountOnHide
        onClick={(event) => event.stopPropagation()}
        className="animate-composer-popover border-border-menu bg-surface-menu rounded-theme-menu-panel z-50 min-w-[10rem] border p-1 shadow-lg outline-hidden"
      >
        {modes.map((mode) => (
          <Ariakit.MenuItem
            key={mode.id}
            hideOnClick={false}
            role="menuitemradio"
            aria-checked={mode.active}
            onClick={mode.onSelect}
            className="text-text-secondary data-[active-item]:bg-surface-hover data-[active-item]:text-text-primary flex cursor-pointer items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-sm"
          >
            <span className="truncate">{mode.label}</span>
            {mode.active && <Check className="size-4 shrink-0" aria-hidden="true" />}
          </Ariakit.MenuItem>
        ))}
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
}

interface BarProps {
  index: number;
  disabled: boolean;
  agentId?: string | null;
  endpoint?: string | null;
  endpointType?: EModelEndpoint | string;
  endpointFileConfig?: EndpointFileConfig;
  useResponsesApi?: boolean;
  conversationId: string;
  conversation: TConversation | null;
  files: Map<string, ExtendedFile>;
  setFiles: FileSetter;
  setFilesLoading: React.Dispatch<React.SetStateAction<boolean>>;
  canAttach: boolean;
  /** The composer box, which the palette anchors to instead of its own button. */
  anchorRef: React.RefObject<HTMLElement>;
  /** Mirrors the old `showEphemeralBadges` gate: agents carry
   *  their own tool config, and a spec can suppress the row outright. */
  showTools: boolean;
  isSubmitting: boolean;
  showSpeech: boolean;
  speechDisabled: boolean;
  hasAddedConversation: boolean;
  /** Code approval and review controls supplied by the composer shell. */
  approvalSlot?: React.ReactNode;
  /** Send, stop or the during-run split button, decided by the caller. */
  actionSlot: React.ReactNode;
  /** Owned by `ChatForm`, which also paints the trace over the textarea. */
  dictation: Dictation;
}

/**
 * The composer's action bar. The palette and the chips for whatever tools are
 * currently on sit left; model/effort, context, speech and send sit right.
 * Inactive tools appear only when pinned as persistent quick controls.
 */
function Bar({
  index,
  disabled,
  agentId,
  endpoint,
  endpointType,
  endpointFileConfig,
  useResponsesApi,
  conversationId,
  conversation,
  files,
  setFiles,
  setFilesLoading,
  canAttach,
  anchorRef,
  showTools,
  isSubmitting,
  showSpeech,
  speechDisabled,
  hasAddedConversation,
  approvalSlot,
  actionSlot,
  dictation,
}: BarProps) {
  const localize = useLocalize();
  const context = useBadgeRowContext();
  /* Latched on the palette's first open and never released: the skills catalog
     is only walked for composers whose palette was actually used, and closing
     it keeps the pages cached rather than refetching per open. */
  const [catalogWanted, setCatalogWanted] = useState(false);
  const [catalogOpenRevision, setCatalogOpenRevision] = useState(0);
  const onPaletteOpen = useCallback(() => {
    setCatalogWanted(true);
    setCatalogOpenRevision((revision) => revision + 1);
  }, []);
  const favorites = useToolFavorites();
  const { entries: allEntries, retrySkills } = usePaletteEntries({
    conversationId,
    agentId,
    enabled: showTools || agentId != null,
    toolsEnabled: showTools,
    catalogEnabled: catalogWanted,
    catalogOpenRevision,
    favoriteKeys: favorites.keys,
  });

  /* Servers with required variables open this before they can be selected; it
     lives here rather than in the palette so dismissing the popover mid-config
     does not unmount the dialog. */
  const mcpConfigProps = context?.mcpServerManager?.getConfigDialogProps();
  /* `usePaletteEntries` already returns nothing once `enabled` is false, so the
     gate lives in one place rather than being re-applied to its result here. */
  const entries = allEntries;

  /* Catalog skills are excluded: a picked skill is staged context for the next
     turn, so it belongs in the tray above the textarea with files and quotes.
     Built-in tool pins remain visible while off. */
  const [serversOpen, setServersOpen] = useState(false);
  const serversTriggerRef = useRef<HTMLButtonElement>(null);
  const openServers = useCallback(() => setServersOpen(true), []);
  const closeServers = useCallback(() => setServersOpen(false), []);
  const serversEntry = useServersEntry(entries, openServers);
  /* Closed with the chip, so a chip that comes back does not reopen the list. */
  if (serversEntry == null && serversOpen) {
    setServersOpen(false);
  }
  const barEntries = useMemo(() => {
    const projected = projectBarEntries(entries);
    return serversEntry != null ? [serversEntry, ...projected] : projected;
  }, [entries, serversEntry]);
  const { rootRef, widths } = useChipWidths(barEntries);

  const { ref: plusRef, width: plusWidth } = useElementSize<HTMLSpanElement>();
  const { ref: controlsRef, width: controlsWidth } = useElementSize<HTMLDivElement>();

  /* A row of their own once they need one, and it runs the full width of the
     composer (the `+` corner included), since the buttons are on the row below
     it rather than in the flow. Only whether they fit is read from the row's
     width: the composer changes width on every frame while a panel beside the
     chat opens or closes, and the bar must not render for each of them. */
  const chipsFitRow = useCallback(
    ({ width }: { width: number }) =>
      chipsFitInline(barEntries, widths, width - plusWidth - controlsWidth - CHIP_GAP * 2),
    [barEntries, widths, plusWidth, controlsWidth],
  );
  const { ref: rowRef, value: inlineChips } = useElementSizeSelect<HTMLDivElement, boolean>(
    chipsFitRow,
  );
  const dictating = dictation.active || dictation.transcribing;

  /* Spoken rather than shown: the recording state is otherwise carried only by
     two buttons quietly changing their names, which a reader will not re-read
     for a control that already has focus. The elapsed seconds stay out of it,
     since a region that changes every second is read every second. */
  let dictationStatus = '';
  if (dictation.transcribing) {
    dictationStatus = localize('com_ui_transcribing');
  } else if (dictation.connection === 'connecting') {
    dictationStatus = localize('com_ui_connecting');
  } else if (dictation.connection === 'reconnecting') {
    dictationStatus = localize('com_ui_reconnecting');
  } else if (dictating) {
    dictationStatus = localize('com_ui_listening');
  }
  /* Live dictation has states worth showing in place of the clock: until it
     connects nothing is being heard, and a reconnect may lose a few words. */
  const dictationLabel =
    dictation.transcribing || dictation.connection != null
      ? dictationStatus
      : formatElapsed(dictation.elapsed);

  /* The arrangement is frozen for the length of a recording. The controls
     shrink to just the elapsed time while one runs, which would otherwise let
     chips qualify for the bottom row and re-mount there mid-animation: a chip
     that changes parent restarts from its new parent's resting state, which is
     no transition at all. */
  const [restingInline, setRestingInline] = useState(true);
  if (!dictating && restingInline !== inlineChips) {
    setRestingInline(inlineChips);
  }
  const chipsInline = dictating ? restingInline : inlineChips;
  const above = chipsInline ? EMPTY_ENTRIES : barEntries;
  const inline = chipsInline ? barEntries : EMPTY_ENTRIES;

  const rowClass = 'flex flex-wrap items-center gap-1.5';
  const barClass = 'flex flex-col gap-1.5 px-2 pb-2';

  const renderChip = (entry: PaletteEntry) => {
    if (entry.key === SERVERS_KEY) {
      return <ServersChip key={entry.key} entry={entry} triggerRef={serversTriggerRef} />;
    }
    const menuModes = chipMenuModes(entry.modes);
    return (
      <Tool
        key={entry.key}
        label={entry.label}
        icon={entry.icon}
        pressed={entry.active}
        hint={localize(entry.active ? 'com_ui_tool_turn_off' : 'com_ui_tool_turn_on', {
          0: entry.label,
        })}
        onClick={(event) => {
          /* Turned off from the keyboard (a click with no pointer count), a tool that is not
             pinned leaves the bar with focus on it: hand focus to the message field rather
             than drop it on the page. A pointer or touch keeps focus where it is. */
          const leaving = event.detail === 0 && entry.active && !entry.pinned;
          entry.onSelect();
          if (leaving) {
            anchorRef.current?.querySelector<HTMLElement>('[data-testid="text-input"]')?.focus();
          }
        }}
        addon={menuModes.length > 0 ? <ChipModes modes={menuModes} /> : undefined}
        data-testid={`composer-active-${entry.itemType}`}
      />
    );
  };

  return (
    <div ref={rootRef} className={barClass}>
      {/* Full-width rows, so the chips run right across the composer including
          the corner the `+` sits in. Labelled the same as the row below: one
          set of tools that happens to need two rows to fit.

          Wrapped in a `0fr`/`1fr` grid rather than dropped outright while
          dictating: height has nothing to animate between unless something
          supplies the two ends, and this supplies them without measuring. */}
      <div
        aria-hidden={above.length === 0 || dictating}
        {...(above.length === 0 || dictating ? { inert: '' } : {})}
        className={cn(
          'duration-theme-normal transition-grid-rows grid ease-out motion-reduce:transition-none',
          above.length > 0 && !dictating ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
        )}
      >
        <div
          className={cn(
            'duration-theme-normal overflow-hidden transition-opacity ease-out motion-reduce:transition-none',
            above.length > 0 && !dictating ? 'opacity-100' : 'opacity-0',
          )}
        >
          {/* Travels down as the row above closes over it, so the chips read as
              moving out of the way rather than being wiped from the bottom up. */}
          <div
            role="list"
            aria-label={localize('com_ui_composer_tools')}
            className={cn(
              rowClass,
              'duration-theme-normal pb-1.5 transition-transform ease-out motion-reduce:transition-none',
              dictating ? 'translate-y-3' : 'translate-y-0',
            )}
          >
            {above.map(renderChip)}
          </div>
        </div>
      </div>
      <div ref={rowRef} className={rowClass}>
        {/* The same control handles attachments and cancelling dictation. */}
        <span ref={plusRef} className="shrink-0" data-icon-motion="off">
          <Palette
            index={index}
            entries={entries}
            retrySkills={retrySkills}
            disabled={disabled}
            dictating={dictating}
            onOpened={onPaletteOpen}
            onCancel={dictation.cancel}
            agentId={agentId}
            endpoint={endpoint}
            endpointType={endpointType}
            endpointFileConfig={endpointFileConfig}
            useResponsesApi={useResponsesApi}
            conversationId={conversationId}
            conversation={conversation}
            files={files}
            setFiles={setFiles}
            setFilesLoading={setFilesLoading}
            canAttach={canAttach}
            anchorRef={anchorRef}
          />
        </span>
        {/* A box rather than `contents` so it has something to move: the split
            only puts chips here when they all fit on this line, so wrapping as
            one unit and wrapping as siblings come to the same layout. */}
        <div
          role="list"
          aria-label={localize('com_ui_composer_tools')}
          aria-hidden={dictating}
          /* Hidden from a reader and unreachable by a pointer, but every chip
             is still a button that Tab would land on. `inert` is what takes
             those out of the tab order along with everything else. */
          {...(dictating ? { inert: '' } : {})}
          className={cn(
            'flex min-w-0 flex-wrap items-center gap-1.5',
            'transition duration-200 ease-out motion-reduce:transition-none',
            dictating ? 'pointer-events-none translate-y-3 opacity-0' : 'translate-y-0 opacity-100',
          )}
        >
          {inline.map(renderChip)}
        </div>
        {/* Auto margin on the main-start side, so the group sits at the end of
            the row whether or not chips share it.

            The mic and the send button hold their places through a recording:
            each takes over the job next to it (stop, and stop-and-send) rather
            than being replaced by a control that slides in somewhere else. Only
            what has no job during a recording actually moves. */}
        <div
          ref={controlsRef}
          className="ms-auto flex shrink-0 items-center gap-1.5"
          data-icon-motion="off"
        >
          {/* One cell holding both: the settled controls drop out of it as the
              elapsed time rises into their place, and the row keeps at least one
              control width so hydrating TokenUsage beside 0:00 never shifts it. */}
          <div className="grid min-w-[max(var(--theme-control-height,2.25rem),1.5rem)]">
            <div
              aria-hidden={dictating}
              {...(dictating ? { inert: '' } : {})}
              className={cn(
                'col-start-1 row-start-1 flex items-center justify-end gap-1.5',
                'transition duration-200 ease-out motion-reduce:transition-none',
                dictating
                  ? 'pointer-events-none translate-y-3 opacity-0'
                  : 'translate-y-0 opacity-100',
              )}
            >
              <Thinking
                index={index}
                disabled={disabled}
                hasAddedConversation={hasAddedConversation}
              />
              <TokenUsage index={index} conversation={conversation} isSubmitting={isSubmitting} />
            </div>
            {/* Arrives and leaves in depth. The elapsed time is not one of the
                things that stepped aside, so it has nowhere to travel from:
                it comes forward into the row and recedes back out of it. */}
            <div
              aria-hidden={!dictating}
              {...(dictating ? {} : { inert: '' })}
              className={cn(
                'col-start-1 row-start-1 flex origin-center items-center justify-end px-1',
                'transition duration-200 ease-out motion-reduce:transition-none',
                dictating ? 'scale-100 opacity-100' : 'pointer-events-none scale-90 opacity-0',
              )}
            >
              <span className="text-text-secondary text-xs tabular-nums" aria-hidden="true">
                {dictationLabel}
              </span>
            </div>
          </div>
          {approvalSlot}
          <span role="status" aria-live="polite" className="sr-only">
            {dictationStatus}
          </span>
          {showSpeech && (
            <RoundButton
              label={dictating ? localize('com_ui_stop') : localize('com_ui_use_micrphone')}
              onClick={dictating ? dictation.stopToComposer : dictation.start}
              unavailable={dictating ? null : dictation.unavailable}
              /* Once the take is handed to the transcriber there is nothing left
                 to stop, and pressing either of these again would only rewrite
                 how a take that has already been committed gets spent. Cancel,
                 on the `+`, stays live: an external transcription in flight can
                 still be thrown away. */
              disabled={
                dictation.transcribing ||
                (!dictating && (speechDisabled || dictation.startDisabled))
              }
            >
              {dictating ? (
                <Square className="size-4 fill-current" aria-hidden="true" />
              ) : (
                <Mic className="size-5" aria-hidden="true" />
              )}
            </RoundButton>
          )}
          {dictating ? (
            <RoundButton
              primary
              label={localize('com_nav_send_message')}
              onClick={dictation.stopAndSend}
              disabled={speechDisabled || dictation.transcribing}
            >
              <SendIcon size={18} />
            </RoundButton>
          ) : (
            actionSlot
          )}
        </div>
      </div>
      {serversEntry != null && (
        <ServersCatalog
          open={serversOpen}
          onClose={closeServers}
          entries={entries}
          returnFocusRef={serversTriggerRef}
        />
      )}
      {mcpConfigProps && (
        <MCPConfigDialog
          {...mcpConfigProps}
          conversationId={conversationId}
          storageContextKey={context?.storageContextKey}
        />
      )}
    </div>
  );
}

export default memo(Bar);
