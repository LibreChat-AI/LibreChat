import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { apiBaseUrl, codeOutputDownload } from 'librechat-data-provider';
import type { TAttachment, TFile, TMessage, UIResource } from 'librechat-data-provider';
import type { Context, ReactNode } from 'react';
import type { ConversationFilesIndex } from '../../core/media';
import { buildConversationFilesIndex, isLocalImagePath } from '../../core/media';
import { NO_RESOURCES, indexResources } from '../../core/markdown/resources';
import { sameMap } from '../../core/same';
import { useShared } from '../shared';

export const MediaBaseContext: Context<string | undefined> = createContext<string | undefined>(
  undefined,
);

export function useMediaBase(): string {
  return useContext(MediaBaseContext) ?? apiBaseUrl();
}

type LoadImage = (path: string, signal?: AbortSignal) => Promise<Blob>;
export const ProtectedImageContext: Context<LoadImage | null> = createContext<LoadImage | null>(
  null,
);

export function getProtectedImagePath(src: string | undefined, base: string): string | undefined {
  const path = src?.startsWith(`${base}/`) ? src.slice(base.length) : undefined;
  return path && (isLocalImagePath(path) || codeOutputDownload(path, base) === src)
    ? path
    : undefined;
}

export function useProtectedImage(src: string | undefined): {
  url: string | undefined;
  failed: boolean;
} {
  const load = useContext(ProtectedImageContext);
  const base = useMediaBase();
  const target = load ? getProtectedImagePath(src, base) : undefined;
  const [image, setImage] = useState<{ target: string; url?: string; failed: boolean }>();
  useEffect(() => {
    if (!load || !target) return;
    const controller = new AbortController();
    let url: string | undefined;
    void load(target, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setImage({ target, url, failed: false });
      },
      () => {
        if (!controller.signal.aborted) setImage({ target, failed: true });
      },
    );
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [load, target]);
  if (!target) return { url: src, failed: false };
  return image?.target === target
    ? { url: image.url, failed: image.failed }
    : { url: undefined, failed: false };
}

export type MediaSources = {
  /**
   * The turn's attachments, addressable by the filename a markdown image
   * names them with. A model that writes `![DTI](5_dti.png)` is referring to
   * a file the run produced, not to a path the browser can fetch, so the
   * markdown renderer resolves the reference through this map.
   */
  attachmentsByName?: ReadonlyMap<string, TAttachment>;
  /**
   * Every attachment with a path, not just images, for resolving a markdown
   * link like `[deck.pptx](/mnt/data/deck.pptx)` to the file the run produced.
   * A name the turn produced more than once, as different files, maps to
   * `undefined`: present but unresolved.
   */
  filesByName?: ReadonlyMap<string, TAttachment | undefined>;
};

export const MediaContext: Context<MediaSources> = createContext<MediaSources>({});
export const useMediaContext = (): MediaSources => useContext(MediaContext);

/**
 * Files produced anywhere in the conversation, indexed with message ancestry,
 * for a markdown link that names a file an earlier turn made. Consulted only
 * when the turn's own `filesByName` misses.
 */
export const ConversationFilesContext: Context<
  ConversationFilesIndex | ReadonlyMap<string, TAttachment> | undefined
> = createContext<ConversationFilesIndex | ReadonlyMap<string, TAttachment> | undefined>(undefined);

/**
 * UI resources returned anywhere in the conversation, by id, for a reply that places one an
 * earlier turn produced. Consulted only when the message's own attachments miss.
 */
export const ConversationResourcesContext: Context<ReadonlyMap<string, UIResource>> =
  createContext<ReadonlyMap<string, UIResource>>(NO_RESOURCES);

function sameAttachment(a: TAttachment | undefined, b: TAttachment | undefined): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  const p = a as Partial<TFile>;
  const q = b as Partial<TFile>;
  return (
    a.filepath === b.filepath &&
    a.filename === b.filename &&
    p.file_id === q.file_id &&
    p.user === q.user &&
    p.source === q.source
  );
}

/**
 * By value on purpose. The messages cache gets a new array on every SSE tick
 * and attachment identity is not guaranteed, so an index that changes identity
 * would re-render every anchor on every token.
 */
function sameFileMap(
  a: ReadonlyMap<string, TAttachment | undefined>,
  b: ReadonlyMap<string, TAttachment | undefined>,
): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [key, x] of a) {
    if (!b.has(key) || !sameAttachment(x, b.get(key))) {
      return false;
    }
  }
  return true;
}

function sameConversationFiles(a: ConversationFilesIndex, b: ConversationFilesIndex): boolean {
  if (!sameFileMap(a.byName, b.byName)) {
    return false;
  }
  if (a.parentById.size !== b.parentById.size) {
    return false;
  }
  for (const [id, parentId] of a.parentById) {
    if (b.parentById.get(id) !== parentId) {
      return false;
    }
  }
  if (a.filesByMessageId.size !== b.filesByMessageId.size) {
    return false;
  }
  for (const [id, files] of a.filesByMessageId) {
    const other = b.filesByMessageId.get(id);
    if (!other || !sameFileMap(files, other)) {
      return false;
    }
  }
  return true;
}

export function ConversationFilesProvider({
  messages,
  children,
}: {
  messages: ReadonlyArray<TMessage> | null | undefined;
  children: ReactNode;
}): ReactNode {
  const stable = useRef<ConversationFilesIndex | null>(null);
  const value = useMemo(() => {
    const next = buildConversationFilesIndex(messages);
    if (stable.current == null || !sameConversationFiles(stable.current, next)) {
      stable.current = next;
    }
    return stable.current;
  }, [messages]);
  const resources = useShared(
    useMemo(() => indexResources(messages), [messages]),
    sameMap,
  );
  return (
    <ConversationFilesContext.Provider value={value}>
      <ConversationResourcesContext.Provider value={resources}>
        {children}
      </ConversationResourcesContext.Provider>
    </ConversationFilesContext.Provider>
  );
}
