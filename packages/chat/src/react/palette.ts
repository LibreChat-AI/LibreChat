import type {
  ChangeEvent,
  CSSProperties,
  Dispatch,
  ReactNode,
  Ref,
  RefObject,
  SetStateAction,
} from 'react';
import type { EndpointFileConfig, TConversation, TFile } from 'librechat-data-provider';
import type { ExtendedFile } from '../core/files';

/** A section of the composer palette's catalog. */
export type PaletteSection = 'tool' | 'skill' | 'mcp';

/** A "Show all" dialog the palette can hand the list over to. */
export type PaletteCatalogSection = 'skill' | 'mcp' | 'files';

/** A refinement drawn on a palette row, such as a tool's configure action. */
export interface PaletteModeView {
  id: string;
  label: string;
  active: boolean;
  onSelect: () => void;
  icon?: ReactNode;
}

/** A status dot and, when known, its accessible status text. */
export interface PaletteStatusView {
  label?: string;
  tone: string;
}

/**
 * One catalog row the palette can list. Tools, skills and servers share this shape; the host
 * builds it from app data and the palette only searches, sorts and draws it.
 */
export interface PaletteEntryView {
  key: string;
  itemType: string;
  itemId: string;
  label: string;
  description?: string;
  icon: ReactNode;
  section: PaletteSection;
  active: boolean;
  favoritable?: boolean;
  /** Kept on the composer bar while off. */
  pinned?: boolean;
  /** Stores the pin. Rows without it draw no pin toggle. */
  onPinChange?: (pinned: boolean) => void;
  onSelect: () => void;
  modes?: PaletteModeView[];
  status?: PaletteStatusView;
}

/** A section the host can pin to the composer bar as one control, such as the MCP Servers chip
 *  that opens every server. Drawn as a toggle on the section's header. */
export interface PalettePinView {
  pinned: boolean;
  onPinChange: (pinned: boolean) => void;
}

/** One upload destination. */
export interface PaletteAttachView {
  id: string;
  label: string;
  icon: ReactNode;
  /** A primary destination stays visible when the rest are folded. */
  primary?: boolean;
  onSelect: () => void;
}

/** What the palette tells its host while it is asking for rows. */
export interface PaletteSourcesInput {
  index: number;
  /** The popup is mounted, including through its leave transition. */
  mounted: boolean;
  open: boolean;
  search: string;
  canAttach: boolean;
  catalog: PaletteCatalogSection | null;
  closeCatalog: () => void;
  catalogReturnRef: RefObject<HTMLElement | null>;
  agentId?: string | null;
  endpoint?: string | null;
  endpointType?: string;
  endpointFileConfig?: EndpointFileConfig;
  useResponsesApi?: boolean;
  conversationId: string;
  conversation: TConversation | null;
  files: Map<string, ExtendedFile>;
  setFiles: (update: SetStateAction<Map<string, ExtendedFile>>) => void;
  setFilesLoading: Dispatch<SetStateAction<boolean>>;
  /** Catalog rows, including the fields only the show-all dialog reads. */
  entries: readonly PaletteEntryView[];
  retrySkills?: () => void;
}

/** Data and dialogs the palette cannot load itself. */
export interface PaletteSources {
  /** Whether the host stores favorites. Without it the palette draws no star and ignores the
   *  favorite shortcut, rather than offering a control that changes nothing. */
  favorites: boolean;
  favoriteKeys: ReadonlySet<string>;
  toggleFavorite(itemType: string, itemId: string): void;
  /** The sections whose header carries a pin toggle. */
  pins: Readonly<Partial<Record<PaletteSection, PalettePinView>>>;
  attachEntries: readonly PaletteAttachView[];
  fileInputRef: Ref<HTMLInputElement>;
  onFileChange(event: ChangeEvent<HTMLInputElement>): void;
  recentFiles: readonly TFile[];
  filesLoading?: boolean;
  retryFiles?: () => void;
  attachFile(file: TFile): void;
  /** The sections whose full list the host shows in a "Show all" dialog, drawn through
   *  `overlays`. A section outside it has no dialog to hand over to, so the palette lists it whole
   *  instead of capping it behind a button that opens nothing. */
  catalogs: readonly PaletteCatalogSection[];
  /** The upload picker dialogs and the show-all catalog. */
  overlays: ReactNode;
}

/** The virtualized list drops its row cache through this. */
export interface PaletteListHandle {
  recomputeRowHeights: (index?: number) => void;
}

/** What the palette gives the host's windowed list. */
export interface PaletteListProps {
  listRef: Ref<PaletteListHandle | null>;
  rowCount: number;
  rowHeight: (info: { index: number }) => number;
  rowRenderer: (info: { index: number; key: string; style: CSSProperties }) => ReactNode;
  height: number;
  scrollToIndex?: number;
  id: string;
  ariaLabel: string;
  className?: string;
}

const NO_FAVORITES: ReadonlySet<string> = new Set();
const EMPTY_FILE_INPUT: RefObject<HTMLInputElement> = { current: null };

const EMPTY_PALETTE_SOURCES: PaletteSources = {
  favorites: false,
  favoriteKeys: NO_FAVORITES,
  toggleFavorite: () => undefined,
  pins: {},
  attachEntries: [],
  fileInputRef: EMPTY_FILE_INPUT,
  onFileChange: () => undefined,
  recentFiles: [],
  attachFile: () => undefined,
  catalogs: [],
  overlays: null,
};

/** Sources for a host that has no catalog: the palette still opens, with nothing to list but the
 *  rows its caller passed. The same object every time, so a list keyed on it does not rebuild. */
export function emptyPaletteSources(): PaletteSources {
  return EMPTY_PALETTE_SOURCES;
}
