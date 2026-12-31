import React, {
  memo,
  useRef,
  useMemo,
  useState,
  useEffect,
  useCallback,
  useLayoutEffect,
} from 'react';
import { useSetAtom } from 'jotai';
import * as Ariakit from '@ariakit/react';
import { apiBaseUrl, isSvgMimeType } from 'librechat-data-provider';
import { X, Pin, Star, Plus, Check, Search, ChevronDown } from 'lucide-react';
import {
  Button,
  cn,
  FileUpload,
  IconButton,
  useLocalize,
  TooltipAnchor,
  useMediaQuery,
} from '@librechat/client';
import type { EndpointFileConfig, TConversation, TFile } from 'librechat-data-provider';
import type {
  PaletteAttachView,
  PaletteCatalogSection,
  PaletteEntryView,
  PaletteListHandle,
  PalettePinView,
  PaletteSection,
} from '../../react/palette';
import type { ExtendedFile } from '../../core/files';
import { emptyPaletteSources } from '../../react/palette';
import { composerLiftFamily } from '../../react/lift';
import { toAbsoluteFilePath } from '../../core/media';
import { isMacPlatform } from '../../core/shortcuts';
import { useComposerHost } from '../../react/input';
import useReducedMotion from '../../react/motion';
import useElementSize from '../../react/size';
import FilePreview from './files/FilePreview';
import { getFileType } from './files/kinds';

const HEADER_HEIGHT = 26;
/** A header carrying its section's "Show all" button, which is taller than the
 *  label alone. */
const HEADER_ACTION_HEIGHT = 32;
/** Rows a capped section shows before the rest move behind "Show all". */
const SECTION_LIMIT = 5;
const ROW_HEIGHT = 34;
const ROW_HEIGHT_DESC = 46;
const ROW_HEIGHT_DESC_MOBILE = 62;
/* Kept short enough that the popup clears the space below the composer, so it
   opens downward instead of Ariakit flipping it up over the thread. */
const LIST_MAX_HEIGHT = 300;
/** Gap between the composer and the popup, and between the popup and the
 *  bottom of the window. Shared with the `gutter` prop so the room the page
 *  makes and the room the popup takes cannot drift apart. */
const POPOVER_GUTTER = 8;
const VIEWPORT_PADDING = 12;
/** Length of the landing screen's lift transition; see `ChatView`'s
 *  `duration-200` on the same element. */
const LIFT_MS = 200;
const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  'text',
  'search',
  'email',
  'url',
  'tel',
  'password',
  'number',
]);
/** A control that takes typing, as opposed to a button or link that merely holds focus. */
const isTextField = (element: Element | null): boolean =>
  element instanceof HTMLTextAreaElement ||
  (element instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(element.type)) ||
  (element instanceof HTMLElement && element.isContentEditable);
/** Hidden until the row is hovered or focused, wherever no pointer is coarse.
 *  Any touchscreen keeps them visible, including a 2-in-1's beside its hovering
 *  trackpad. `transition-none` overrides IconButton's color fade so the reveal
 *  is an appear, not a tint. */
const ROW_ACTION_REVEAL =
  'transition-none opacity-100 group-focus-within/row:opacity-100 group-hover/row:opacity-100 no-touch:opacity-0';
/** How long the folded destinations take to fade before they give up their
 *  space; matches `.animate-composer-palette-row-out` in `style.css`. */
const ROW_FADE_MS = 110;
const MORE_ROW_KEY = 'attach:more';
/** How long a row takes to reach a new offset, and on what curve. */
const ROW_SHIFT_MS = 260;
const ROW_SHIFT_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
/** Separator for the row-set signature; cannot occur in a row key. */
const KEY_SEP = '\u0000';
const NO_ENTERING: ReadonlySet<string> = new Set();
const NO_ROWS: PaletteRow[] = [];
/** Spelled out for the platform, since this is read aloud: "Mod" is a
 *  developer's shorthand and not a key on anybody's keyboard. */
const FAVORITE_MODIFIER = isMacPlatform ? '\u2318' : 'Ctrl';

/** A row's element id, derived from its identity so the combobox keeps naming
 *  the same row as the list rearranges under it. Scoped per composer index:
 *  split view mounts one palette per pane, and a shared id would point the
 *  secondary combobox's `aria-controls` and `aria-activedescendant` at the
 *  primary pane's list. */
const rowElementId = (index: number, key: string) => {
  let encodedKey = '';
  for (let i = 0; i < key.length; i++) {
    encodedKey += key.charCodeAt(i).toString(16).padStart(4, '0');
  }
  return `palette-row-${index}-${encodedKey}`;
};

const SECTION_LABEL: Record<PaletteSection, string> = {
  tool: 'com_ui_composer_tools',
  skill: 'com_ui_skills',
  mcp: 'com_ui_composer_mcp',
};

type PaletteRow =
  | {
      type: 'header';
      key: string;
      label: string;
      showAll?: PaletteCatalogSection;
      pin?: PalettePinView;
    }
  | { type: 'attach'; key: string; entry: PaletteAttachView }
  | { type: 'retry'; key: string; label: string; retry: () => void }
  | { type: 'more'; key: string; label: string }
  | { type: 'file'; key: string; file: TFile }
  | { type: 'entry'; key: string; entry: PaletteEntryView; isFavorite: boolean };

const isSelectable = (row: PaletteRow) => row.type !== 'header' || row.showAll != null;

/** Ranks a match so exact prefixes float above incidental description hits. */
function scoreEntry(label: string, description: string | undefined, query: string): number {
  const lower = label.toLowerCase();
  if (lower.startsWith(query)) {
    return 0;
  }
  if (lower.includes(query)) {
    return 1;
  }
  if (description?.toLowerCase().includes(query) === true) {
    return 2;
  }
  return -1;
}

/** The file's own date, in the user's locale, as the row's second line. */
function formatFileDate(file: TFile): string {
  const raw = file.updatedAt ?? file.createdAt;
  if (raw == null) {
    return '';
  }
  return new Date(raw).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function isTextTruncated(element: HTMLElement): boolean {
  return element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight;
}

function rowHeight(row: PaletteRow, wrapDescription = false): number {
  if (row.type === 'header') {
    return row.showAll != null || row.pin != null ? HEADER_ACTION_HEIGHT : HEADER_HEIGHT;
  }
  if (
    row.type === 'entry' &&
    row.entry.description != null &&
    row.entry.description.trim() !== ''
  ) {
    return wrapDescription ? ROW_HEIGHT_DESC_MOBILE : ROW_HEIGHT_DESC;
  }
  if (row.type === 'file') {
    return ROW_HEIGHT_DESC;
  }
  return ROW_HEIGHT;
}

interface PinToggleProps {
  label: string;
  pinned: boolean;
  onPinChange: (pinned: boolean) => void;
  /** Sits beside a section heading, sized and styled like the heading's other action. */
  header?: boolean;
}

/** Keeps a control on the composer bar while it is off. The name stays the same in both states;
 *  `aria-pressed` and the filled glyph say which one it is in. No tooltip, like the favorite star
 *  beside it: one would take the palette's first Escape for itself. */
function PinToggle({ label, pinned, onPinChange, header = false }: PinToggleProps) {
  const glyph = (
    <Pin
      className={cn(
        'h-4 w-4',
        pinned ? 'text-text-primary' : 'text-text-secondary group-hover:text-text-primary',
      )}
      fill={pinned ? 'currentColor' : 'none'}
      aria-hidden="true"
    />
  );
  const toggle = (event: React.MouseEvent) => {
    event.stopPropagation();
    onPinChange(!pinned);
  };
  if (header) {
    return (
      <Button
        type="button"
        variant="section-action"
        size="icon-xs"
        aria-label={label}
        aria-pressed={pinned}
        onClick={toggle}
        className="group"
      >
        {glyph}
      </Button>
    );
  }
  return (
    <IconButton
      size="xs"
      shape="square"
      variant="row-action"
      label={label}
      aria-pressed={pinned}
      onClick={toggle}
      className="group"
    >
      {glyph}
    </IconButton>
  );
}

export interface ComposerPaletteProps {
  /** Composer index, so a split view lifts only the side that opened a popup. */
  index: number;
  disabled?: boolean;
  /** A recording is running: the button drops the take instead of opening the
   *  palette, and its glyph turns into the close mark to say so. */
  dictating?: boolean;
  /** Fired when the popover opens; the bar uses the first call to start
   *  loading the full skills catalog. */
  onOpened?: () => void;
  onCancel?: () => void;
  agentId?: string | null;
  endpoint?: string | null;
  endpointType?: string;
  endpointFileConfig?: EndpointFileConfig;
  useResponsesApi?: boolean;
  conversationId: string;
  conversation: TConversation | null;
  files: Map<string, ExtendedFile>;
  setFiles: (update: React.SetStateAction<Map<string, ExtendedFile>>) => void;
  setFilesLoading: React.Dispatch<React.SetStateAction<boolean>>;
  /** Attach destinations are hidden when the endpoint cannot take uploads. */
  canAttach: boolean;
  /** Owned by `Bar`, which also renders the active ones as chips (derived once
   *  there so the skills catalog is not walked twice per render). */
  entries: readonly PaletteEntryView[];
  retrySkills?: () => void;
  /** The composer box the popover anchors to, so it matches its width. */
  anchorRef: React.RefObject<HTMLElement | null>;
}

/**
 * The composer's single entry point for everything that is not typing: upload
 * destinations, built-in tools, skills and MCP servers, all searchable from one
 * input and all favouritable.
 *
 * Replaces the old split between the attach `+` menu and the tools gear, and
 * the pin/drag/wiggle badge row: a starred row floats into Favourites, which
 * is server-persisted and shared with the tools marketplace. Pins stay with the
 * host: a row or section header it gives a pin carries a toggle, the one place
 * a chip is pinned to or unpinned from the composer bar.
 *
 * The list is virtualized (catalogs run to hundreds of skills and MCP servers),
 * so keyboard navigation is driven manually against the flat row model rather
 * than by an Ariakit composite, mirroring `SkillsCommand`. Favouriting is a
 * pointer action on the star and `Mod+D` on the active row, keeping each row a
 * single valid `option` rather than nesting a button inside it.
 */
function Palette({
  index,
  disabled,
  dictating = false,
  onOpened,
  onCancel,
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
  entries,
  retrySkills,
  anchorRef,
}: ComposerPaletteProps): React.JSX.Element {
  const localize = useLocalize();
  const { renderPaletteList, usePaletteSources } = useComposerHost();
  /* Ariakit owns the open state rather than a controlled `open`/`setOpen` pair:
     with the controlled form, hide-on-interact-outside fired on mousedown and
     the disclosure's own click re-opened it, so clicking `+` while the palette
     was up reopened it instead of closing it. */
  /* Above the composer on a phone, where the composer sits at the bottom of the
     screen; the lift below exists only to make room for the downward popup. */
  const mobile = useMediaQuery('(max-width: 767px), (pointer: coarse)');
  const popover = Ariakit.usePopoverStore({ placement: mobile ? 'top-start' : 'bottom-start' });
  const open = popover.useState('open');
  useEffect(() => {
    if (open) {
      onOpened?.();
    }
  }, [open, onOpened]);
  const mounted = popover.useState('mounted');
  const [search, setSearch] = useState('');
  /* Kept across openings rather than reset with the search: someone who uploads
     to a tool once will do it again, and re-expanding every time is the cost of
     hiding it. */
  const [showAllAttach, setShowAllAttach] = useState(false);
  /** The section whose "Show all" dialog is open, if any. */
  const [catalog, setCatalog] = useState<PaletteCatalogSection | null>(null);
  /** Set while the palette closes to hand over to a dialog, so its close does
   *  not pull focus back into the composer from under the dialog. */
  const openingCatalogRef = useRef(false);
  /** Where focus lands when a dialog the palette opened closes: "Show all", or an upload
   *  destination's own. */
  const catalogReturnRef = useRef<HTMLElement | null>(null);
  const {
    favorites: favoritesEnabled,
    favoriteKeys,
    toggleFavorite,
    pins,
    attachEntries,
    fileInputRef,
    onFileChange,
    recentFiles,
    filesLoading,
    retryFiles,
    attachFile,
    catalogs,
    overlays,
  } = (usePaletteSources ?? emptyPaletteSources)({
    index,
    mounted,
    open,
    search,
    canAttach,
    catalog,
    retrySkills,
    closeCatalog: () => setCatalog(null),
    catalogReturnRef,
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
    entries,
  });
  /* Closing runs in two beats, so the rows below never slide up through a hole
     where the folded destinations used to be: they fade where they stand, and
     only once they are gone does the list close over them. */
  const [collapsing, setCollapsing] = useState(false);
  /* What the disclosure says it is: the moment it is clicked shut it reads as
     closed, while the rows it is closing over are still fading out. */
  const expanded = showAllAttach && !collapsing;
  /* The row itself, not where it currently sits. A row that moves (starred
     into favourites, pushed down by a disclosure) keeps the highlight, and the
     id the combobox points at keeps naming something that exists. */
  const [activeKey, setActiveKey] = useState('');
  /* Only a keyboard move scrolls the list. Driving this from the highlight
     alone let hovering a half-visible row scroll it into view, which moved the
     rows under a resting pointer. */
  const [scrollToActive, setScrollToActive] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<PaletteListHandle | null>(null);
  const listBodyRef = useRef<HTMLDivElement>(null);
  const disclosureRef = useRef<HTMLButtonElement>(null);
  /** Whether the latest interaction with the palette was a touch or pen press,
   *  or `null` before any. The device's primary pointer cannot answer this: a
   *  tablet with a hardware keyboard stays `(pointer: coarse)` while typing. */
  const touchInteractionRef = useRef<boolean | null>(null);
  const isTouch = () =>
    touchInteractionRef.current ?? window.matchMedia('(pointer: coarse)').matches;
  const recordPointer = useCallback((event: { pointerType?: string }) => {
    if (typeof event.pointerType === 'string') {
      touchInteractionRef.current = event.pointerType !== 'mouse';
    }
  }, []);
  const recordKeyboard = useCallback(() => {
    touchInteractionRef.current = false;
  }, []);
  /* Window capture sees every press and key while the palette is up, including
     the outside press that closes it, whatever event shape Ariakit acts on. */
  useEffect(() => {
    if (!mounted) {
      return;
    }
    window.addEventListener('pointerdown', recordPointer, true);
    window.addEventListener('keydown', recordKeyboard, true);
    return () => {
      window.removeEventListener('pointerdown', recordPointer, true);
      window.removeEventListener('keydown', recordKeyboard, true);
    };
  }, [mounted, recordPointer, recordKeyboard]);
  const liftAtom = useMemo(() => composerLiftFamily(index), [index]);
  const setLift = useSetAtom(liftAtom);
  const { ref: popoverRef, height: popupHeight } = useElementSize<HTMLDivElement>();
  const { ref: measureList, height: mobileListHeight } = useElementSize<HTMLDivElement>();
  const reducedMotion = useReducedMotion();

  /* Rather than let the popup push the document taller (which puts a scrollbar
     on a page that had none), the landing screen raises itself by whatever the
     popup cannot fit, and follows the popup as searching grows and shrinks it.

     The room needed is measured against where the composer sits *unlifted*,
     captured on opening while the lift is still zero. Measuring it live would
     read a composer that has already moved out of the way: the overflow would
     look solved, the page would drop back, and the two would fight. */
  /* The composer moves under a transform, which is not a layout change and so
     nothing tells the popup its anchor has shifted. Repositioning it for the
     length of the lift keeps the two glued together for the whole ride. */
  const followRef = useRef<number | null>(null);
  const cancelFollow = useCallback(() => {
    if (followRef.current != null) {
      cancelAnimationFrame(followRef.current);
      followRef.current = null;
    }
  }, []);
  const follow = useCallback(() => {
    cancelFollow();
    if (reducedMotion) {
      popover.render();
      return;
    }
    const start = performance.now();
    const step = () => {
      popover.render();
      followRef.current = performance.now() - start < LIFT_MS ? requestAnimationFrame(step) : null;
    };
    followRef.current = requestAnimationFrame(step);
  }, [cancelFollow, popover, reducedMotion]);

  useEffect(() => cancelFollow, [cancelFollow]);

  /* The popup stays "mounted" through its leave transition, so a composer
     unmounted inside that window never reaches the reset below and leaves the
     landing screen holding a lift with no popup under it. */
  const appliedLiftRef = useRef(0);
  const applyLift = useCallback(
    (nextLift: number): boolean => {
      if (appliedLiftRef.current === nextLift) {
        return false;
      }
      appliedLiftRef.current = nextLift;
      setLift(nextLift);
      return true;
    },
    [setLift],
  );
  useEffect(
    () => () => {
      applyLift(0);
    },
    [applyLift],
  );
  const baselineRef = useRef<number | null>(null);
  const updateLift = useCallback(() => {
    if (!mounted || mobile) {
      baselineRef.current = null;
      cancelFollow();
      applyLift(0);
      return;
    }
    if (baselineRef.current == null) {
      const anchor = anchorRef.current;
      if (!anchor) {
        return;
      }
      baselineRef.current = anchor.getBoundingClientRect().bottom;
    }
    if (popupHeight === 0) {
      return;
    }
    const needed = popupHeight + POPOVER_GUTTER + VIEWPORT_PADDING;
    const viewport = window.visualViewport;
    const viewportBottom =
      viewport != null ? viewport.offsetTop + viewport.height : window.innerHeight;
    const nextLift = Math.max(0, Math.ceil(needed - (viewportBottom - baselineRef.current)));
    if (applyLift(nextLift)) {
      follow();
    }
  }, [mounted, mobile, popupHeight, cancelFollow, applyLift, anchorRef, follow]);

  useLayoutEffect(updateLift, [updateLift]);

  useEffect(() => {
    if (!mounted || mobile) {
      return;
    }
    const viewport = window.visualViewport;
    const handleLayoutResize = () => {
      const anchor = anchorRef.current;
      if (anchor != null) {
        baselineRef.current = anchor.getBoundingClientRect().bottom + appliedLiftRef.current;
      }
      updateLift();
    };
    window.addEventListener('resize', handleLayoutResize);
    viewport?.addEventListener('resize', updateLift);
    viewport?.addEventListener('scroll', updateLift);
    return () => {
      window.removeEventListener('resize', handleLayoutResize);
      viewport?.removeEventListener('resize', updateLift);
      viewport?.removeEventListener('scroll', updateLift);
    };
  }, [mounted, mobile, updateLift, anchorRef]);

  const query = search.trim().toLowerCase();

  /** One pass over each source: filter by query, split favourites out, then
   *  flatten to the row model the virtualized list renders from. */
  const rows = useMemo<PaletteRow[]>(() => {
    /* The disclosure button lives here too, so this component stays mounted for
       the whole conversation. Deriving the list while the popup is down meant
       walking the entire catalog on every keystroke in the message box, for
       rows nobody was looking at. */
    if (!mounted) {
      return NO_ROWS;
    }
    const favoriteMatches: PaletteEntryView[] = [];
    const buckets: Record<PaletteSection, PaletteEntryView[]> = { tool: [], skill: [], mcp: [] };
    /** Sections with a row that moved up into favourites. */
    const starred = new Set<PaletteSection>();

    for (const entry of entries) {
      if (query !== '' && scoreEntry(entry.label, entry.description, query) < 0) {
        continue;
      }
      if (entry.favoritable !== false && favoriteKeys.has(entry.key)) {
        favoriteMatches.push(entry);
        starred.add(entry.section);
        continue;
      }
      buckets[entry.section].push(entry);
    }

    if (query !== '') {
      const rank = (entry: PaletteEntryView) => scoreEntry(entry.label, entry.description, query);
      const byRank = (a: PaletteEntryView, b: PaletteEntryView) => rank(a) - rank(b);
      favoriteMatches.sort(byRank);
      buckets.tool.sort(byRank);
      buckets.skill.sort(byRank);
      buckets.mcp.sort(byRank);
    }

    const next: PaletteRow[] = [];

    if (favoriteMatches.length > 0) {
      next.push({
        type: 'header',
        key: 'h:favorites',
        label: localize('com_ui_tools_view_favorites'),
      });
      for (const entry of favoriteMatches) {
        next.push({ type: 'entry', key: entry.key, entry, isFavorite: true });
      }
    }

    if (canAttach) {
      /* Searching reaches every destination: the disclosure is there to keep the
         resting list short, not to make a row unfindable by name. */
      const matched =
        query === ''
          ? attachEntries.filter((item) => showAllAttach || item.primary === true)
          : attachEntries.filter((item) => item.label.toLowerCase().includes(query));
      const folded = query === '' && attachEntries.some((item) => item.primary !== true);
      if (matched.length > 0 || folded) {
        next.push({ type: 'header', key: 'h:attach', label: localize('com_ui_composer_attach') });
        for (const entry of matched) {
          next.push({ type: 'attach', key: entry.id, entry });
        }
        if (folded) {
          next.push({
            type: 'more',
            key: MORE_ROW_KEY,
            /* The label carries the state rather than `aria-expanded`, which an
               `option` may not have: the word is what a screen reader reads and
               what a sighted user sees, so neither has to infer it from the
               chevron alone. */
            label: expanded
              ? localize('com_ui_composer_attach_less')
              : localize('com_ui_composer_attach_more'),
          });
        }
      }
    }

    const pushSection = (section: PaletteSection) => {
      const list = buckets[section];
      const pin = pins[section];
      /* A pinned section keeps its header while every row of it sits under
         Favourites, since the header is the only place its pin is drawn. A
         search that matches none of its own rows still drops it. */
      const pinHeld = pin != null && query === '' && starred.has(section);
      if (list.length === 0 && !pinHeld && !(section === 'skill' && retrySkills)) {
        return;
      }
      /* Tools are a short fixed set; skills and servers run to hundreds, so
         the palette keeps a handful and the dialog holds the rest. A host with
         no dialog for the section gets the whole list instead. */
      const capped = section !== 'tool' && catalogs.includes(section);
      next.push({
        type: 'header',
        key: `h:${section}`,
        label: localize(SECTION_LABEL[section]),
        showAll: capped ? section : undefined,
        pin,
      });
      const shown = capped ? list.slice(0, SECTION_LIMIT) : list;
      for (const entry of shown) {
        next.push({ type: 'entry', key: entry.key, entry, isFavorite: false });
      }
    };

    pushSection('tool');
    pushSection('skill');
    if (retrySkills) {
      next.push({
        type: 'retry',
        key: 'retry:skills',
        label: localize('com_ui_composer_retry_skills'),
        retry: retrySkills,
      });
    }
    pushSection('mcp');

    if (canAttach && (recentFiles.length > 0 || filesLoading || retryFiles)) {
      const filesCatalog = catalogs.includes('files');
      next.push({
        type: 'header',
        key: 'h:files',
        label: localize('com_ui_composer_files'),
        showAll: filesCatalog ? 'files' : undefined,
      });
      for (const file of filesCatalog ? recentFiles.slice(0, SECTION_LIMIT) : recentFiles) {
        next.push({ type: 'file', key: `file:${file.file_id}`, file });
      }
      if (retryFiles) {
        next.push({
          type: 'retry',
          key: 'retry:files',
          label: localize('com_ui_composer_retry_files'),
          retry: retryFiles,
        });
      }
    }

    return next;
  }, [
    mounted,
    entries,
    favoriteKeys,
    pins,
    query,
    attachEntries,
    showAllAttach,
    expanded,
    recentFiles,
    filesLoading,
    retryFiles,
    retrySkills,
    canAttach,
    catalogs,
    localize,
  ]);

  /** Where every row sits and how tall the list is, in one pass. */
  const layout = useMemo(() => {
    const tops = new Map<string, number>();
    let height = 0;
    for (const row of rows) {
      tops.set(row.key, height);
      height += rowHeight(row, mobile);
    }
    return { tops, height };
  }, [rows, mobile]);

  /** The row set itself, ignoring anything that changes inside a row. */
  const signature = useMemo(() => rows.map((row) => row.key).join(KEY_SEP), [rows]);

  /* Rows that gain or lose a neighbour travel to their new offsets, and the
     rows that caused it fade in where they land. Any change to the row set
     earns this (a starred entry moving up into favourites, an upload landing
     in the files section, the attach disclosure folding) except one: a change
     that came with the query. Under a search the list is being replaced rather
     than rearranged, and sliding one set of contents into the place of another
     reads as the list lagging behind the typing.

     Written as a suppression rather than as an opt-in so that the ordinary
     case needs no signal to reach the move: anything that rearranges the list,
     from anywhere, is carried by it. */
  const [settled, setSettled] = useState({ signature, query });
  const [entering, setEntering] = useState<ReadonlySet<string>>(NO_ENTERING);
  const [instant, setInstant] = useState(false);
  if (settled.signature !== signature) {
    const rearranged = settled.query === query;
    setSettled({ signature, query });
    setInstant(!rearranged);
    if (!rearranged) {
      setEntering(NO_ENTERING);
    } else {
      const before = new Set(settled.signature.split(KEY_SEP));
      const arrived = new Set<string>();
      for (const row of rows) {
        if (!before.has(row.key)) {
          arrived.add(row.key);
        }
      }
      setEntering(arrived);
    }
  }

  /* Held for the one frame the suppressed change is drawn in, so the next
     rearrangement moves rather than jumps. */
  useEffect(() => {
    if (!instant) {
      return;
    }
    const frame = requestAnimationFrame(() => setInstant(false));
    return () => cancelAnimationFrame(frame);
  }, [instant]);

  /* Two things happen here, both after the list has already been redrawn.

     The list measures each row once and keeps the offsets, so a row that
     changes height in place (a two-line entry starred into a section that
     starts one row higher) is drawn at a stale offset and lands on top of its
     neighbour. Only the widget holds that cache, so only the widget can drop
     it.

     Then every row that changed place is sent back to where it was and let go,
     which is the only way to move these rows that survives what starring one
     does to the DOM. A row jumping from its section up into favourites makes
     React re-insert every row it passed, and a re-inserted node loses the
     transition it was about to run: starring an entry jumped while unstarring
     the same entry animated. Playing the move after the re-insertion, rather
     than asking the browser to notice it, is what makes the two symmetric. */
  const previousTops = useRef(layout.tops);
  const layoutSignature = `${mobile ? 'm' : 'd'}:${signature}`;
  const measuredSignature = useRef(layoutSignature);
  useLayoutEffect(() => {
    /* Dropping the cache re-walks every offset from the top of the list, so it
       is worth doing only when the rows or their mobile wrapping height changed. */
    if (measuredSignature.current !== layoutSignature) {
      measuredSignature.current = layoutSignature;
      listRef.current?.recomputeRowHeights(0);
    }
    const before = previousTops.current;
    previousTops.current = layout.tops;
    const body = listBodyRef.current;
    /* Where there is no Web Animations API to play the move with, the rows just
       arrive where they belong, the same as asking for no motion. */
    if (instant || body == null || typeof body.animate !== 'function' || reducedMotion) {
      return;
    }
    for (const element of body.querySelectorAll<HTMLElement>('[data-row-key]')) {
      const key = element.dataset.rowKey;
      const from = key == null ? undefined : before.get(key);
      const to = key == null ? undefined : layout.tops.get(key);
      if (from == null || to == null || from === to) {
        continue;
      }
      element.animate([{ transform: `translateY(${from - to}px)` }, { transform: 'none' }], {
        duration: ROW_SHIFT_MS,
        easing: ROW_SHIFT_EASING,
      });
    }
  }, [layout, layoutSignature, instant, reducedMotion]);

  /** Second beat of the close: the faded rows give up their space. */
  useEffect(() => {
    if (!collapsing) {
      return;
    }
    if (reducedMotion) {
      setCollapsing(false);
      setShowAllAttach(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setCollapsing(false);
      setShowAllAttach(false);
    }, ROW_FADE_MS);
    return () => window.clearTimeout(timer);
  }, [collapsing, reducedMotion]);

  /* A section's "Show all" is reachable by the arrows, but never the resting
     highlight: Enter straight after opening should pick a row, not a dialog. */
  const firstSelectable = useMemo(() => {
    const firstRow = rows.findIndex((row) => row.type !== 'header');
    return firstRow === -1 ? rows.findIndex(isSelectable) : firstRow;
  }, [rows]);

  /** Where the active row sits now, falling back to the first row that can be
   *  chosen once the query has filtered the old one away. */
  const activeIndex = useMemo(() => {
    const found = activeKey === '' ? -1 : rows.findIndex((row) => row.key === activeKey);
    if (found !== -1) {
      return found;
    }
    return firstSelectable === -1 ? 0 : firstSelectable;
  }, [activeKey, rows, firstSelectable]);

  const activeRow = rows[activeIndex];

  /* Stable across renders: the list compares this by identity and throws away
     its whole style cache whenever it changes. */
  const measureRow = useCallback(
    ({ index: row }: { index: number }) => rowHeight(rows[row], mobile),
    [rows, mobile],
  );

  /* Cleared on unmount rather than on close: the popup stays up through its
     leave animation, so clearing on close emptied the field and repopulated the
     list in full view of the user.
     The highlight goes with it. It follows the pointer as well as the arrows,
     so keeping it made the next opening light up whatever row or "Show all"
     the pointer last crossed, wherever the pointer now is. */
  const [wasMounted, setWasMounted] = useState(false);
  if (mounted !== wasMounted) {
    setWasMounted(mounted);
    if (!mounted) {
      setSearch('');
      setActiveKey('');
      setScrollToActive(false);
      if (collapsing) {
        setCollapsing(false);
        setShowAllAttach(false);
      }
    }
  }

  const step = useCallback(
    (direction: 1 | -1) => {
      if (rows.length === 0) {
        return;
      }
      let next = activeIndex;
      for (let i = 0; i < rows.length; i++) {
        next = (next + direction + rows.length) % rows.length;
        if (isSelectable(rows[next])) {
          setActiveKey(rows[next].key);
          setScrollToActive(true);
          return;
        }
      }
    },
    [rows, activeIndex],
  );

  const activate = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) {
        return;
      }
      if (row.type === 'header') {
        if (row.showAll == null) {
          return;
        }
        openingCatalogRef.current = true;
        catalogReturnRef.current =
          anchorRef.current?.querySelector<HTMLElement>('[data-testid="text-input"]') ?? null;
        popover.hide();
        setCatalog(row.showAll);
        return;
      }
      if (row.type === 'retry') {
        row.retry();
        return;
      }
      if (row.type === 'attach') {
        /* The palette's own close rule: a touch leaves the field alone, so the on-screen
           keyboard stays down. */
        const touch = touchInteractionRef.current ?? window.matchMedia('(pointer: coarse)').matches;
        catalogReturnRef.current = touch
          ? null
          : (anchorRef.current?.querySelector<HTMLElement>('[data-testid="text-input"]') ?? null);
        popover.hide();
        row.entry.onSelect();
        return;
      }
      /* Reveals the rest of the section in place, so the palette stays open.
         The disclosure slides down past the rows it just revealed, so the
         highlight is asked to follow it rather than snap back to the top. */
      if (row.type === 'more') {
        if (expanded) {
          if (reducedMotion) {
            setShowAllAttach(false);
          } else {
            setCollapsing(true);
          }
          return;
        }
        setCollapsing(false);
        setShowAllAttach(true);
        return;
      }
      /* Terminal like an upload destination: the file lands in the tray, which
         the open palette is covering. */
      if (row.type === 'file') {
        popover.hide();
        attachFile(row.file);
        return;
      }
      /* Every catalog row is a toggle, so the palette stays open and several can
         be flipped in one visit. Only an attach destination, which hands off to
         a file picker, dismisses it. */
      row.entry.onSelect();
    },
    [rows, popover, attachFile, expanded, reducedMotion, anchorRef],
  );

  /**
   * The popup is portaled but still a React descendant of the composer box, so
   * a row's click bubbles into the box's own "focus the textarea" handler. On a
   * row that leaves the palette open (a disclosure, or a catalog toggle meant to
   * be flipped several times in one visit) that pulls focus off the combobox
   * mid-visit and can dismiss the popup. Rows that dismiss it themselves are
   * left alone: handing focus back to the composer is exactly what should
   * happen there.
   */
  const handleRowClick = useCallback(
    (event: React.MouseEvent, index: number) => {
      const row = rows[index];
      if (row != null && row.type !== 'attach' && row.type !== 'file') {
        event.stopPropagation();
      }
      activate(index);
    },
    [rows, activate],
  );

  const toggleFavoriteAt = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!favoritesEnabled || !row || row.type !== 'entry' || row.entry.favoritable === false) {
        return;
      }
      toggleFavorite(row.entry.itemType, row.entry.itemId);
    },
    [rows, favoritesEnabled, toggleFavorite],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      /* Arrows pick an IME candidate and Enter commits it; Safari reports the committing Enter
         only through keyCode 229. None of them is a palette command. */
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        step(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        step(-1);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        activate(activeIndex);
        return;
      }
      if (favoritesEnabled && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        toggleFavoriteAt(activeIndex);
        return;
      }
      if (e.key === 'Backspace' && search === '') {
        popover.hide();
        return;
      }
      if (e.key === 'Escape') {
        popover.hide();
      }
    },
    [step, activate, activeIndex, favoritesEnabled, toggleFavoriteAt, search, popover],
  );

  /* Keyed by the row's own identity rather than by the index the list hands
     out. Under index keys a row that changes place is a box that stays put
     while its contents are swapped, so nothing about the change is animatable;
     keyed this way the box follows its row and its offset can be moved to. */
  /* Bound to the pane here because the renderer's own `index` parameter is the
     row index. */
  const paletteRowId = useCallback((key: string) => rowElementId(index, key), [index]);
  const listId = `composer-palette-list-${index}`;
  const helpId = `composer-palette-help-${index}`;

  /* The windowed list brings the active row into view through `scrollToIndex`. The plain grid
     has no such prop, so an arrow past the visible rows is followed here. */
  useEffect(() => {
    if (renderPaletteList != null || !scrollToActive || activeRow == null) {
      return;
    }
    const element = document.getElementById(paletteRowId(activeRow.key));
    if (element != null && typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ block: 'nearest' });
    }
  }, [renderPaletteList, scrollToActive, activeRow, paletteRowId]);

  const rowRenderer = useCallback(
    ({ index, style }: { index: number; key: string; style: React.CSSProperties }) => {
      const row = rows[index];
      /* A row that had no neighbour to arrive from (a section header the
         starred entry brought with it, the destinations behind the fold)
         appears where it lands rather than travelling there. */
      const arrived = entering.has(row.key);
      if (row.type === 'header') {
        return (
          <div
            key={row.key}
            data-row-key={row.key}
            style={style}
            role="row"
            aria-rowindex={index + 1}
            className={cn('flex gap-0.5 pe-1.5', arrived && 'animate-composer-palette-row')}
          >
            <div
              role="columnheader"
              className={cn(
                'text-text-secondary flex flex-1 px-2 text-xs font-medium tracking-wide uppercase',
                row.showAll != null || row.pin != null ? 'items-center' : 'items-end pb-1',
              )}
            >
              {row.label}
            </div>
            {/* Always shown, unlike a row's: a header has no hover of its own to
                reveal it, and once its chip is unpinned this is the way back. */}
            {row.pin != null && (
              <div role="gridcell" className="flex shrink-0 items-center">
                <PinToggle
                  header
                  label={localize('com_ui_pin_var', { 0: row.label })}
                  pinned={row.pin.pinned}
                  onPinChange={row.pin.onPinChange}
                />
              </div>
            )}
            {row.showAll != null && (
              <div
                id={paletteRowId(row.key)}
                role="gridcell"
                tabIndex={-1}
                aria-selected={index === activeIndex}
                onMouseEnter={() => {
                  setActiveKey(row.key);
                  setScrollToActive(false);
                }}
                className="flex shrink-0 items-center self-center"
              >
                {/* Ends where the check mark of the rows below ends, and its snug size keeps the
                    pill clear of the pin column of the rows above. */}
                <Button
                  type="button"
                  variant="quiet"
                  size="snug-xs"
                  tabIndex={-1}
                  data-active={index === activeIndex || undefined}
                  aria-label={localize('com_ui_composer_show_all_label', { 0: row.label })}
                  onClick={(event) => handleRowClick(event, index)}
                >
                  {localize('com_ui_show_all')}
                </Button>
              </div>
            )}
          </div>
        );
      }

      const isActive = index === activeIndex;

      if (row.type === 'more' || row.type === 'retry') {
        return (
          <div
            key={row.key}
            data-row-key={row.key}
            style={style}
            role="row"
            tabIndex={-1}
            aria-rowindex={index + 1}
            onClick={(event) => handleRowClick(event, index)}
            onMouseEnter={() => {
              setActiveKey(row.key);
              setScrollToActive(false);
            }}
            className={cn(
              'text-text-secondary flex rounded-lg text-sm',
              isActive && 'bg-surface-hover',
              arrived && 'animate-composer-palette-row',
            )}
          >
            <div
              id={paletteRowId(row.key)}
              role="gridcell"
              aria-selected={isActive}
              className="min-w-0 flex-1"
            >
              <Button variant="row-content" tabIndex={-1} className="h-full w-full">
                {row.type === 'more' && (
                  <ChevronDown
                    aria-hidden="true"
                    className={cn(
                      'animate-composer-icon size-4 shrink-0',
                      expanded && '-rotate-180',
                    )}
                  />
                )}
                <span className="truncate">{row.label}</span>
              </Button>
            </div>
          </div>
        );
      }

      if (row.type === 'file') {
        const { file } = row;
        return (
          <div
            key={row.key}
            data-row-key={row.key}
            style={style}
            role="row"
            tabIndex={-1}
            aria-rowindex={index + 1}
            onClick={(event) => handleRowClick(event, index)}
            onMouseEnter={() => {
              setActiveKey(row.key);
              setScrollToActive(false);
            }}
            className={cn(
              'text-text-secondary flex rounded-lg text-sm',
              isActive && 'bg-surface-hover',
              arrived && 'animate-composer-palette-row',
            )}
          >
            <div
              id={paletteRowId(row.key)}
              role="gridcell"
              aria-selected={isActive}
              className="min-w-0 flex-1"
            >
              <Button variant="row-content" tabIndex={-1} className="h-full w-full">
                {/* The wrapper carries the fallback tile color; the image itself
                    hides on error so an unreachable thumbnail (remote storage,
                    expired links) degrades to an empty tile instead of a broken
                    glyph. */}
                {file.type?.startsWith('image') === true && !isSvgMimeType(file.type) ? (
                  <span
                    aria-hidden="true"
                    className="bg-surface-tertiary size-7 shrink-0 overflow-hidden rounded-md"
                  >
                    {/* Keyed by the path so a virtualized row that is reused for
                        another file gets a fresh image, not one still hidden by
                        the previous file's failed load. */}
                    <img
                      key={file.filepath}
                      src={toAbsoluteFilePath(file.filepath, apiBaseUrl())}
                      alt=""
                      className="h-full w-full object-cover"
                      onError={(event) => {
                        event.currentTarget.classList.add('hidden');
                      }}
                    />
                  </span>
                ) : (
                  <FilePreview
                    file={file}
                    fileType={getFileType(file.type)}
                    className="size-7 rounded-md"
                  />
                )}
                <span className="flex min-w-0 flex-1 flex-col justify-center">
                  <span className="truncate">{file.filename}</span>
                  <span className="text-text-secondary truncate text-xs">
                    {formatFileDate(file)}
                  </span>
                </span>
              </Button>
            </div>
          </div>
        );
      }

      const isEntry = row.type === 'entry';
      /* The folded destinations are the one departure the list can wait for:
         the disclosure is closing them itself, rather than reacting to a change
         that has already happened. */
      const departing = row.type === 'attach' && row.entry.primary !== true && collapsing;
      const { label, icon } = row.entry;
      const description = isEntry ? row.entry.description?.trim() : undefined;
      const status = isEntry ? row.entry.status : undefined;
      const checked = isEntry ? row.entry.active : false;
      const favorited = isEntry && row.isFavorite;
      const canFavorite = favoritesEnabled && isEntry && row.entry.favoritable !== false;
      const onPinChange = isEntry ? row.entry.onPinChange : undefined;
      const pinned = isEntry && row.entry.pinned === true;
      const modes = isEntry ? row.entry.modes : undefined;

      return (
        <div
          key={row.key}
          data-row-key={row.key}
          style={style}
          role="row"
          tabIndex={-1}
          aria-rowindex={index + 1}
          onClick={(event) => handleRowClick(event, index)}
          onMouseEnter={() => {
            setActiveKey(row.key);
            setScrollToActive(false);
          }}
          className={cn(
            'group/row relative flex items-stretch gap-1 rounded-lg text-sm',
            /* On-state reads as full-strength text with an accent icon and a
               check in the last column, apart from the keyboard highlight. */
            checked ? 'text-text-primary' : 'text-text-secondary',
            isActive && 'bg-surface-hover',
            arrived && !departing && 'animate-composer-palette-row',
            departing && 'animate-composer-palette-row-out pointer-events-none',
          )}
        >
          <div
            id={paletteRowId(row.key)}
            role="gridcell"
            aria-selected={isActive}
            className="flex min-w-0 flex-1 items-center"
          >
            <Button
              variant="row-content"
              tabIndex={-1}
              aria-pressed={isEntry ? checked : undefined}
              aria-label={
                favorited ? `${label}, ${localize('com_ui_tools_view_favorites')}` : undefined
              }
              className="h-full min-w-0 flex-1"
            >
              <span
                className={cn('relative flex shrink-0', checked && 'text-accent-primary')}
                aria-hidden="true"
              >
                {icon}
                {status != null && (
                  /* Sits on the icon's corner like the MCP menu's server items;
                     the ring takes the popup's surface so the dot reads as cut
                     out of the glyph. */
                  <span
                    className={cn(
                      'border-presentation absolute -right-1 -bottom-1 size-2.5 rounded-full border-2',
                      status.tone,
                    )}
                  />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col justify-center">
                <span className={cn('truncate', checked && 'font-medium')}>{label}</span>
                {/* Announce the status when a label is available. */}
                {status?.label && <span className="sr-only">{status.label}</span>}
                {description != null && description !== '' && (
                  <TooltipAnchor
                    description={description}
                    side="bottom"
                    focusable={false}
                    showOnHover={(event) => isTextTruncated(event.currentTarget)}
                    className="cursor-pointer"
                    render={
                      <span
                        className={cn(
                          'text-text-secondary text-xs',
                          mobile ? 'line-clamp-2 whitespace-normal' : 'truncate',
                        )}
                      >
                        {description}
                      </span>
                    }
                  />
                )}
              </span>
            </Button>
          </div>
          {modes != null && modes.length > 0 && (
            <div role="gridcell" className="flex shrink-0 items-center gap-1">
              {modes.map((mode) =>
                mode.icon != null ? (
                  <span key={mode.id} className={ROW_ACTION_REVEAL}>
                    <IconButton
                      size="xs"
                      shape="square"
                      variant="row-action"
                      label={mode.label}
                      className="group"
                      onClick={(event) => {
                        event.stopPropagation();
                        mode.onSelect();
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="text-text-secondary group-hover:text-text-primary"
                      >
                        {mode.icon}
                      </span>
                    </IconButton>
                  </span>
                ) : (
                  <Button
                    key={mode.id}
                    variant="chip-toggle"
                    aria-pressed={mode.active}
                    onClick={(event) => {
                      event.stopPropagation();
                      mode.onSelect();
                    }}
                  >
                    {mode.label}
                  </Button>
                ),
              )}
            </div>
          )}
          {onPinChange != null && (
            <div
              role="gridcell"
              className={cn('flex shrink-0 items-center', !canFavorite && 'pe-1')}
            >
              <span className={pinned ? undefined : ROW_ACTION_REVEAL}>
                <PinToggle
                  label={localize('com_ui_pin_var', { 0: label })}
                  pinned={pinned}
                  onPinChange={onPinChange}
                />
              </span>
            </div>
          )}
          {canFavorite && (
            <div role="gridcell" className="flex shrink-0 items-center pe-1">
              <span className={ROW_ACTION_REVEAL}>
                <IconButton
                  size="xs"
                  shape="square"
                  variant="row-action"
                  label={localize(favorited ? 'com_ui_unfavorite' : 'com_ui_favorite')}
                  aria-pressed={favorited}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleFavorite(row.entry.itemType, row.entry.itemId);
                  }}
                  className="group"
                >
                  <Star
                    className={cn(
                      'h-4 w-4',
                      favorited
                        ? 'text-series-4 group-hover:text-series-4'
                        : 'text-text-secondary group-hover:text-text-primary',
                    )}
                    fill={favorited ? 'currentColor' : 'none'}
                    aria-hidden="true"
                  />
                </IconButton>
              </span>
            </div>
          )}
          {/* One column for the on state, the same place on every row, so it
              never sits between a row and its mode pills. The row's
              `aria-pressed` carries it for a reader. */}
          {isEntry && (
            <div aria-hidden="true" className="flex w-6 shrink-0 items-center justify-center pe-1">
              {checked && <Check className="text-accent-primary size-4" />}
            </div>
          )}
        </div>
      );
    },
    [
      rows,
      mobile,
      activeIndex,
      handleRowClick,
      favoritesEnabled,
      toggleFavorite,
      localize,
      expanded,
      entering,
      collapsing,
      paletteRowId,
    ],
  );

  const desiredListHeight = Math.min(layout.height, LIST_MAX_HEIGHT);
  const listHeight = mobile ? Math.min(desiredListHeight, mobileListHeight) : desiredListHeight;
  const disclosureLabel = dictating
    ? localize('com_ui_cancel')
    : localize('com_ui_composer_palette');

  return (
    <>
      <FileUpload ref={fileInputRef} handleFileChange={onFileChange}>
        {/* Opens downward like the thinking popup on wider screens, and above
            on a phone; Ariakit flips a downward one above on its own once the
            composer sits too low for it to fit below. */}
        <Ariakit.PopoverProvider store={popover}>
          {/* The disclosure is the outer component and the tooltip is what it
              renders through, not the other way round: passing a
              `PopoverDisclosure` as `TooltipAnchor`'s `render` swallowed the
              disclosure's own click handler and the popover never opened.
              The IconButton renders transparent (`ghost`) by default, so this
              wrapper's own background is what shows through it for the
              open/dictating state, rather than restyling the button itself. */}
          <span
            className={cn(
              'group rounded-theme-control-round inline-flex',
              (open || dictating) && 'bg-surface-hover',
            )}
          >
            <Ariakit.PopoverDisclosure
              ref={disclosureRef}
              /* The upload-file shortcut clicks this control, resolving it by the
                 `data-testid` below rather than by an `id`: both split panes
                 mount a composer, so a shared `id` is invalid HTML and pins the
                 shortcut to whichever pane comes first in the document. A test id
                 may repeat, which lets the shortcut scope itself to the focused
                 form. */
              disabled={disabled}
              aria-label={disclosureLabel}
              /* Ariakit honours `defaultPrevented`, so cancelling dictation
                 through the disclosure does not also open the popover. */
              onPointerDown={recordPointer}
              onKeyDown={recordKeyboard}
              onClick={(event) => {
                if (dictating) {
                  event.preventDefault();
                  onCancel?.();
                  return;
                }
                // A shortcut or keyboard activation dispatches a click without a pointer.
                if (event.detail === 0) {
                  recordKeyboard();
                }
                if (!popover.getState().open && isTouch()) {
                  // Safari does not focus a tapped button. Release the message field if typing.
                  event.currentTarget.focus({ preventScroll: true });
                }
              }}
              render={
                <TooltipAnchor
                  description={disclosureLabel}
                  render={<IconButton label={disclosureLabel} size="md" shape="theme" />}
                />
              }
              data-testid="composer-palette-button"
              data-upload-shortcut={String(!dictating)}
            >
              {/* The same glyph turned a quarter of the way round is the close
                  mark, so the button reads as one control changing state rather
                  than two icons swapping. */}
              <Plus
                className={cn(
                  'animate-composer-icon size-5',
                  open || dictating
                    ? 'text-text-primary rotate-45'
                    : 'text-text-secondary group-hover:text-text-primary',
                )}
                aria-hidden="true"
              />
            </Ariakit.PopoverDisclosure>
          </span>
          {/* Keep fixed positioning outside the main container query boundary.
              Floating UI treats that boundary as a containing block and subtracts
              its offset even in browsers where fixed elements use the viewport. */}
          <Ariakit.Popover
            data-icon-motion="off"
            portal
            data-chat-pane-portal={index}
            preserveTabOrder
            fixed
            gutter={POPOVER_GUTTER}
            ref={mobile ? undefined : popoverRef}
            unmountOnHide
            initialFocus={inputRef}
            // Touch opens for browsing. Only a tap on search should raise the keyboard.
            autoFocusOnShow={() => !isTouch()}
            /* Ariakit otherwise restores focus to the disclosure, leaving the
               composer inert after Escape, an outside click, or a terminal
               upload row. Keep a touch close from summoning the on-screen
               keyboard, but return keyboard users to the message field for
               every close path through the popover itself. */
            autoFocusOnHide={false}
            onClose={() => {
              window.requestAnimationFrame(() => {
                /* Reopened within the frame: that session owns the input and
                   the field must not take focus from it. Handed over to a
                   "Show all" dialog: the dialog owns focus now. */
                if (popover.getState().open || openingCatalogRef.current) {
                  openingCatalogRef.current = false;
                  return;
                }
                const touch = isTouch();
                /* Each opening answers for itself: a later one opened by the
                   upload shortcut must not inherit this session's input. */
                touchInteractionRef.current = null;
                if (touch) {
                  return;
                }
                /* A press on another text field closed the palette, and that field has the caret
                   now: the other pane's composer, a search box. Taking focus back would pull it
                   out from under the click. */
                const focused = document.activeElement;
                if (
                  isTextField(focused) &&
                  popover.getState().contentElement?.contains(focused) !== true
                ) {
                  return;
                }
                anchorRef.current
                  ?.querySelector<HTMLElement>('[data-testid="text-input"]')
                  ?.focus();
              });
            }}
            /* Without this the trigger could not close the palette: mousedown on
             * it counts as "outside", so Ariakit hid the popup and the button's
             * own click immediately re-opened it. */
            hideOnInteractOutside={(event) =>
              !disclosureRef.current?.contains(event.target as Node)
            }
            getAnchorRect={() => {
              const rect = anchorRef.current?.getBoundingClientRect() ?? null;
              const viewport = window.visualViewport;
              if (!mobile || rect == null || viewport == null) {
                return rect;
              }
              // Convert pageTop to client coordinates, including Safari's panned viewport.
              const top = document.documentElement.getBoundingClientRect().top + viewport.pageTop;
              const bottom = top + viewport.height;
              // If the keyboard covers the composer, anchor to the visible bottom instead.
              return rect.top < top || rect.bottom > bottom
                ? new DOMRect(rect.x, bottom, rect.width, 0)
                : rect;
            }}
            aria-label={localize('com_ui_composer_palette')}
            style={{ width: 'var(--popover-anchor-width)' }}
            className={cn(
              'animate-composer-popover border-border-menu bg-surface-menu rounded-theme-popover z-50 flex max-w-[95vw] flex-col overflow-hidden border shadow-lg outline-hidden',
              mobile && 'max-h-[var(--popover-available-height)]',
            )}
          >
            {/* The whole row is the search target, not just the input: the icon
                and the padding around it read as part of the field, so clicking
                them has to land in the field too.

                The popup is portaled but still a React descendant of the
                composer box, so its clicks bubble through the React tree into
                the box's own "focus the textarea" handler, which would take
                the focus straight back off the field. */}
            <div
              onClick={(event) => {
                event.stopPropagation();
                inputRef.current?.focus({ preventScroll: true });
              }}
              className="border-border-light flex shrink-0 cursor-text items-center gap-2 border-b px-3 py-2"
            >
              <Search className="text-text-secondary h-4 w-4 shrink-0" aria-hidden="true" />
              <input
                ref={inputRef}
                role="combobox"
                /* The input only exists while the popover is open, and the
                   grid below stays mounted (empty on a dry search), so the
                   widget state cannot contradict what is on screen. */
                aria-expanded="true"
                aria-haspopup="grid"
                autoComplete="off"
                aria-controls={listId}
                aria-activedescendant={
                  activeRow != null && isSelectable(activeRow)
                    ? paletteRowId(activeRow.key)
                    : undefined
                }
                aria-describedby={helpId}
                aria-label={localize('com_ui_composer_palette_search')}
                placeholder={localize('com_ui_composer_palette_search')}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={handleKeyDown}
                data-testid="composer-palette-search"
                className="text-text-primary placeholder:text-text-secondary focus-visible:ring-focus-control w-full min-w-0 rounded-md border-0 bg-transparent text-sm shadow-none ring-0 focus:border-0 focus:ring-0 focus:outline-hidden focus-visible:ring-2 focus-visible:outline-hidden"
              />
              {mobile && (
                <Ariakit.PopoverDismiss
                  onClick={(event) => event.stopPropagation()}
                  render={<IconButton label={localize('com_ui_close')} size="md" />}
                >
                  <X className="size-4" aria-hidden="true" />
                </Ariakit.PopoverDismiss>
              )}
              <span id={helpId} className="sr-only">
                {favoritesEnabled
                  ? localize('com_ui_composer_palette_help', { 0: FAVORITE_MODIFIER })
                  : localize('com_ui_composer_palette_help_basic')}
              </span>
            </div>
            {rows.length === 0 && (
              /* A search that matches nothing is a state change with nothing
                 to focus, so it has to be said rather than only drawn. A
                 sibling of the grid, not a replacement: the combobox keeps
                 pointing at the empty collection it controls. */
              <div
                role="status"
                aria-live="polite"
                className="text-text-secondary px-2 py-6 text-center text-sm"
              >
                {localize('com_ui_composer_no_results')}
              </div>
            )}
            <div
              ref={listBodyRef}
              className={cn(rows.length > 0 && 'p-1.75', mobile && 'flex min-h-0 flex-col')}
            >
              {/* Size the virtualizer from the space left after the search bar, not from the
                  unclipped list. Otherwise the last rows can be unreachable when scrolling. */}
              <div
                ref={mobile ? measureList : undefined}
                className={mobile ? 'min-h-0' : undefined}
                style={mobile ? { height: desiredListHeight } : undefined}
              >
                {renderPaletteList != null ? (
                  renderPaletteList({
                    listRef,
                    rowCount: rows.length,
                    rowHeight: measureRow,
                    rowRenderer,
                    height: listHeight,
                    scrollToIndex: scrollToActive ? activeIndex : undefined,
                    id: listId,
                    ariaLabel: localize('com_ui_composer_palette'),
                    className: cn(
                      'focus:outline-hidden',
                      layout.height > listHeight && 'composer-palette-scroll',
                    ),
                  })
                ) : (
                  /* The same grid the windowed list draws, with every row mounted. A presentational
                   scroller between the grid and its rows cannot be made transparent: it always
                   renders `aria-label` and `aria-readonly`, which only a grid may carry. */
                  <div
                    id={listId}
                    role="grid"
                    aria-label={localize('com_ui_composer_palette')}
                    aria-rowcount={rows.length}
                    tabIndex={-1}
                    style={{ height: listHeight }}
                    className={cn(
                      'overflow-y-auto focus:outline-hidden',
                      layout.height > listHeight && 'composer-palette-scroll',
                    )}
                  >
                    <div role="rowgroup">
                      {rows.map((row, index) =>
                        rowRenderer({
                          index,
                          key: row.key,
                          style: { height: rowHeight(row, mobile) },
                        }),
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </Ariakit.Popover>
        </Ariakit.PopoverProvider>
      </FileUpload>
      {overlays}
    </>
  );
}

const ComposerPalette: React.NamedExoticComponent<ComposerPaletteProps> = memo(Palette);

export default ComposerPalette;
