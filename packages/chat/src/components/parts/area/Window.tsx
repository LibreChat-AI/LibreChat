import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X, ArrowLeft } from 'lucide-react';
import { useAtomValue, useSetAtom } from 'jotai';
import { cn, Spinner, useLocalize, useMediaQuery } from '@librechat/client';
import type {
  ForwardRefExoticComponent,
  MutableRefObject,
  RefAttributes,
  ReactElement,
} from 'react';
import type { TImageEditShape } from 'librechat-data-provider';
import type { AreaDraft, AreaEditable } from '../../../react/area';
import type { AreaDetails, AreaSource } from './Result';
import type { AreaResult } from '../../../core/area';
import type { SurfaceHandle } from './Surface';
import {
  editableOf,
  areaDraftKey,
  areaDraftsAtom,
  selectAreaDraft,
  EMPTY_AREA_DRAFT,
} from '../../../react/area';
import { useMediaBase, useProtectedImage } from '../../../react/parts/media';
import { useMessageContext } from '../../../react/message';
import { toAbsoluteFilePath } from '../../../core/media';
import { WINDOW, HEADER, STAGE, FOOTER } from './stage';
import { errorCopyKey } from '../../../core/errors';
import { areaNextStep } from '../../../core/area';
import { Corner, EditButton } from './Corner';
import { History, Tools } from './Toolbar';
import { useImageAreaOf } from './useArea';
import Surface from './Surface';
import Result from './Result';
import Prompt from './Prompt';

const MAX_HISTORY = 50;
/** Pictures the image tools cannot take a mask for, told by their name. */
const UNSUPPORTED = /\.(gif|svg|bmp|tiff?|heic|avif)(\?|$)/i;

/** The height left above an on-screen keyboard, while one covers part of the window. */
function useKeyboardHeight(): number | undefined {
  const [height, setHeight] = useState<number>();
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) {
      return;
    }
    const measure = () =>
      setHeight(window.innerHeight - viewport.height > 120 ? viewport.height : undefined);
    measure();
    viewport.addEventListener('resize', measure);
    return () => viewport.removeEventListener('resize', measure);
  }, []);
  return height;
}

type AreaButtonProps = {
  fileId: string;
  name: string;
  onOpen: () => void;
  /** Whether the button is there, which the picture's place in the window depends on. */
  onOffered: (offered: boolean) => void;
};

/** Keeps a sent entry's marks (its `changed` if any, else its `sent`) on its own branch without touching unsent. */
function keepOnBranch(all: Record<string, AreaDraft>, key: string): Record<string, AreaDraft> {
  const current = all[key];
  if (!current) {
    return all;
  }
  return {
    ...all,
    [key]: {
      ...current,
      sentId: null,
      replaces: null,
      changed: current.changed ?? editableOf(current),
    },
  };
}

/** Removes a succeeded sent entry when untouched, or keeps its `changed` edits on its own branch. */
function finishSentEntry(all: Record<string, AreaDraft>, key: string): Record<string, AreaDraft> {
  const current = all[key];
  if (!current) {
    return all;
  }
  if (current.changed == null) {
    const { [key]: _done, ...rest } = all;
    return rest;
  }
  return { ...all, [key]: { ...current, sentId: null, replaces: null } };
}

/** Newest sent message id associated with `pictureKey`, for hosts that only read `sentId`. */
function latestSentId(drafts: Record<string, AreaDraft>, pictureKey: string): string | null {
  const keys = Object.keys(drafts);
  for (let i = keys.length - 1; i >= 0; i--) {
    const entry = drafts[keys[i]];
    if (entry?.sentId != null && (entry.picture === pictureKey || keys[i] === pictureKey)) {
      return entry.sentId;
    }
  }
  return null;
}

/** Binds a picture occurrence to its active sent entry or unsent entry. */
function useScopedArea(fileId: string, messageId?: string | null) {
  const pictureKey = areaDraftKey(fileId, messageId);
  const drafts = useAtomValue(areaDraftsAtom);
  const setDrafts = useSetAtom(areaDraftsAtom);
  const fallbackSentId = latestSentId(drafts, pictureKey);
  const area = useImageAreaOf(fileId, fallbackSentId);
  const {
    key: draftKey,
    draft,
    turn,
  } = selectAreaDraft(
    drafts,
    pictureKey,
    area?.turnOf,
    area ? { sentId: fallbackSentId, turn: area.turn } : undefined,
  );
  const setDraft = useCallback(
    (update: (current: AreaEditable) => AreaEditable, clearRefusal = false) =>
      setDrafts((all) => {
        if (draftKey !== pictureKey && !(draftKey in all)) {
          return all;
        }
        const entry = all[draftKey] ?? EMPTY_AREA_DRAFT;
        const isSent =
          draftKey !== pictureKey ||
          entry.sentId != null ||
          entry.replaces != null ||
          entry.changed != null;
        const base = isSent ? (entry.changed ?? editableOf(entry)) : entry;
        const next = update(base);
        if (next === base && !clearRefusal) {
          return all;
        }
        if (isSent) {
          return {
            ...all,
            [draftKey]: {
              ...entry,
              ...(clearRefusal && { sentId: null, replaces: entry.sentId ?? entry.replaces }),
              changed: next,
            },
          };
        }
        return { ...all, [draftKey]: { ...entry, ...next } };
      }),
    [draftKey, pictureKey, setDrafts],
  );
  return { pictureKey, draftKey, draft, setDraft, setDrafts, area, turn };
}

/**
 * The image window's way into editing an area: shown where the chat's agent can, and taking the
 * reader back to an edit that was still running when the window was closed.
 */
export const AreaButton: ForwardRefExoticComponent<
  AreaButtonProps & RefAttributes<HTMLButtonElement>
> = forwardRef<HTMLButtonElement, AreaButtonProps>(function AreaButton(
  { fileId, name, onOpen, onOffered },
  ref,
) {
  const { messageId } = useMessageContext();
  const { draftKey, draft, setDrafts, area, turn } = useScopedArea(fileId, messageId);
  const status = turn?.status;
  const offered = area?.supported === true && !UNSUPPORTED.test(name);
  const openRef = useRef(onOpen);
  openRef.current = onOpen;

  useLayoutEffect(() => onOffered(offered), [offered, onOffered]);

  useEffect(() => {
    if (status === 'working') {
      openRef.current();
    } else if (status === 'done') {
      /* Remove only if untouched; keep `changed` edits on this entry's own branch. */
      setDrafts((all) =>
        all[draftKey]?.sentId === draft.sentId ? finishSentEntry(all, draftKey) : all,
      );
    } else if (status === 'stopped') {
      setDrafts((all) =>
        all[draftKey]?.sentId === draft.sentId ? keepOnBranch(all, draftKey) : all,
      );
    }
  }, [status, draftKey, draft.sentId, setDrafts]);

  if (!offered) {
    return null;
  }
  return <EditButton ref={ref} onClick={onOpen} />;
});

type EditorProps = {
  fileId: string;
  /** The chat message that holds this picture (differs from context when editing a new result). */
  messageId?: string | null;
  /** The picture being edited. */
  source: AreaSource;
  escapeRef: MutableRefObject<(() => boolean) | null>;
  details?: AreaDetails;
  onBack: () => void;
  onClose: () => void;
  onError: () => void;
  /** Moves the window on to editing the picture that was just made. */
  onContinue: (result: AreaResult) => void;
};

function Editor({
  fileId,
  messageId,
  source,
  escapeRef,
  details,
  onBack,
  onClose,
  onError,
  onContinue,
}: EditorProps) {
  const localize = useLocalize();
  const { pictureKey, draftKey, draft, setDraft, setDrafts, area, turn } = useScopedArea(
    fileId,
    messageId,
  );
  const [refused, setRefused] = useState(false);
  const [resultFailed, setResultFailed] = useState(false);
  const compact = useMediaQuery('(max-width: 640px)');
  const touch = useMediaQuery('(pointer: coarse)');
  const keyboardHeight = useKeyboardHeight();
  const surfaceRef = useRef<SurfaceHandle>(null);
  const windowRef = useRef<HTMLDivElement>(null);
  const coalesced = useRef<string>();
  const sending = useRef(false);

  const working = turn?.status === 'working';
  const result = turn?.status === 'done' ? turn.result : null;
  const stopped = turn?.status === 'stopped';
  const status = turn?.status;
  /* While a request runs (including chat Regenerate), show the sent request, not later changes. */
  const shown = !working && draft.changed ? draft.changed : draft;

  useEffect(() => setResultFailed(false), [result?.fileId]);

  /* A finished edit removes itself only if untouched, keeping `changed` (or marks on broken result) on its own branch. */
  const doneRef = useRef(false);
  const resultFailedRef = useRef(false);
  const draftKeyRef = useRef(draftKey);
  doneRef.current = result != null;
  resultFailedRef.current = resultFailed;
  draftKeyRef.current = draftKey;
  useEffect(
    () => () => {
      if (!doneRef.current) {
        return;
      }
      const key = draftKeyRef.current;
      if (resultFailedRef.current) {
        setDrafts((all) => (all[key]?.sentId != null ? keepOnBranch(all, key) : all));
        return;
      }
      setDrafts((all) => finishSentEntry(all, key));
    },
    [setDrafts],
  );

  /* Stopped from the chat: keep this entry's marks on its own branch without touching unsent. */
  useEffect(() => {
    if (stopped && draft.sentId != null) {
      setDrafts((all) => keepOnBranch(all, draftKey));
    }
  }, [stopped, draft.sentId, draftKey, setDrafts]);

  /* A second press before this one has taken effect sends nothing. */
  useEffect(() => {
    sending.current = false;
  });

  /* The control that had focus is gone after a change of state: keep focus in the window, on the
     tool switch or the picture, whichever comes first. Neither opens a tooltip over itself. */
  useEffect(() => {
    const node = windowRef.current;
    if (node && !node.contains(document.activeElement)) {
      node
        .querySelector<HTMLElement>('[role="radio"][aria-checked="true"], [role="application"]')
        ?.focus({ preventScroll: true });
    }
  }, [status]);

  useEffect(() => {
    escapeRef.current = () => {
      if (surfaceRef.current?.resetZoom()) {
        return true;
      }
      if (working || result) {
        return false;
      }
      onBack();
      return true;
    };
    return () => {
      escapeRef.current = null;
    };
  });

  const supported = area?.supported === true;
  const running = area?.running === true;

  let failure: string | undefined;
  let next: ReturnType<typeof areaNextStep> | undefined;
  if (turn?.status === 'failed') {
    const key = turn.code ? errorCopyKey(turn.code) : undefined;
    failure = localize((key ?? 'com_ui_area_failed') as Parameters<typeof localize>[0]);
    next = areaNextStep(turn.code);
  } else if (refused && !working) {
    failure = localize('com_ui_area_failed');
    next = 'retry';
  }

  const ready =
    shown.shapes.length > 0 && supported && !running && (next == null || next === 'retry');
  /* An area that could not be read can be sent again only once it has changed. */
  const unreadable = next === 'redraw';

  const change = useCallback(
    (shapes: TImageEditShape[], coalesce?: string) => {
      const same = coalesce != null && coalesced.current === coalesce;
      coalesced.current = coalesce;
      setRefused(false);
      setDraft(
        (current) => ({
          ...current,
          shapes,
          past: same ? current.past : [...current.past, current.shapes].slice(-MAX_HISTORY),
          future: [],
        }),
        unreadable,
      );
    },
    [unreadable, setDraft],
  );

  const undo = () => {
    coalesced.current = undefined;
    setDraft((current) => {
      const shapes = current.past[current.past.length - 1];
      if (!shapes) {
        return current;
      }
      return {
        ...current,
        shapes,
        past: current.past.slice(0, -1),
        future: [current.shapes, ...current.future],
      };
    }, unreadable);
  };

  const redo = () => {
    coalesced.current = undefined;
    setDraft((current) => {
      const [shapes, ...future] = current.future;
      if (!shapes) {
        return current;
      }
      return {
        ...current,
        shapes,
        past: [...current.past, current.shapes],
        future,
      };
    }, unreadable);
  };

  const send = () => {
    if (!area || !ready || sending.current) {
      return;
    }
    sending.current = true;
    const sentId = area.send(
      { file_id: fileId, shapes: shown.shapes },
      shown.text.trim(),
      draft.sentId ?? draft.replaces,
    );
    setRefused(sentId == null);
    if (sentId != null) {
      setDrafts((all) => {
        const current = all[draftKey] ?? EMPTY_AREA_DRAFT;
        const nextSent = current.changed ?? editableOf(current);
        const { [draftKey]: _moved, ...rest } = all;
        return {
          ...rest,
          [sentId]: { ...nextSent, picture: pictureKey, sentId, replaces: null },
        };
      });
    }
  };

  const stop = () => {
    if (!working) {
      return;
    }
    area?.stop(draft.sentId ?? draftKey);
    setRefused(false);
    setDrafts((all) => keepOnBranch(all, draftKey));
    /* To where the change is sent again. On touch this would raise the keyboard. */
    if (!touch) {
      windowRef.current?.querySelector('textarea')?.focus({ preventScroll: true });
    }
  };

  const handleResultError = useCallback(() => setResultFailed(true), []);

  if (result) {
    return (
      <Result
        source={source}
        result={result}
        details={details}
        onResultError={handleResultError}
        onContinue={(version) => {
          if (version === 'new') {
            onContinue(result);
            return;
          }
          setDrafts((all) =>
            resultFailed ? keepOnBranch(all, draftKey) : finishSentEntry(all, draftKey),
          );
        }}
        onClose={onClose}
      />
    );
  }

  let note: string | undefined;
  if (!working) {
    if (!supported) {
      note = localize('com_error_image_edit_not_supported');
    } else if (running) {
      note = localize('com_error_image_edit_not_queueable');
    } else if (failure == null && keyboardHeight == null) {
      note = localize('com_ui_area_nearby');
    }
  }

  const tools = (
    <Tools
      tool={shown.tool}
      size={shown.size}
      keys={!touch}
      onTool={(tool) => setDraft((current) => ({ ...current, tool }))}
      onSize={(size) => setDraft((current) => ({ ...current, size }))}
    />
  );
  const history = (
    <History
      undo={shown.past.length ? undo : undefined}
      redo={shown.future.length ? redo : undefined}
      clear={shown.shapes.length ? () => change([]) : undefined}
    />
  );

  return (
    <div
      ref={windowRef}
      className={cn(WINDOW, 'text-text-primary')}
      style={keyboardHeight == null ? undefined : { height: keyboardHeight }}
      onKeyDown={(event) => {
        const typing = (event.target as HTMLElement).tagName === 'TEXTAREA';
        if (typing || working || !(event.metaKey || event.ctrlKey)) {
          return;
        }
        const key = event.key.toLowerCase();
        if (key === 'z' && !event.shiftKey) {
          event.preventDefault();
          undo();
        } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
          event.preventDefault();
          redo();
        }
      }}
    >
      <div className={HEADER}>
        {working ? (
          <Corner label={localize('com_ui_close')} onClick={onClose}>
            <X className="size-6" aria-hidden="true" />
          </Corner>
        ) : (
          <Corner label={localize('com_ui_back')} onClick={onBack}>
            <ArrowLeft className="size-5 rtl:rotate-180" aria-hidden="true" />
          </Corner>
        )}
        {!working && compact && history}
        {!working && !compact && (
          <div className="mx-auto flex items-center gap-4 lg:gap-8">
            {tools}
            {history}
          </div>
        )}
        {!working && !compact && <span className="w-10 shrink-0" aria-hidden="true" />}
      </div>

      <div className={STAGE}>
        <Surface
          ref={surfaceRef}
          src={source.src}
          alt={source.name}
          label={localize('com_ui_area_surface', { 0: source.name })}
          shapes={shown.shapes}
          tool={shown.tool}
          size={shown.size}
          readOnly={working}
          onChange={change}
          onError={onError}
        >
          {working ? (
            <span
              role="status"
              className="bg-surface-inverted text-text-inverted flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium whitespace-nowrap"
            >
              <Spinner className="size-4" />
              {localize('com_ui_area_editing')}
            </span>
          ) : null}
        </Surface>
      </div>

      {/* The keyboard leaves no height to hold free. */}
      <div className={keyboardHeight == null ? FOOTER : 'flex shrink-0 flex-col gap-3'}>
        {!working && compact && keyboardHeight == null && tools}
        <Prompt
          text={shown.text}
          onText={(text) => setDraft((current) => ({ ...current, text }))}
          onSend={send}
          onStop={stop}
          working={working}
          failure={failure}
          retry={next === 'retry'}
          ready={ready}
          note={note === failure ? undefined : note}
        />
      </div>
    </div>
  );
}

/** The image window while an area of its picture is edited, one picture after the next. */
export default function AreaWindow({
  fileId,
  src,
  name,
  args,
  onBack,
  ...props
}: Omit<EditorProps, 'onContinue' | 'source' | 'messageId'> & {
  src?: string;
  name: string;
  args?: Record<string, unknown>;
}): ReactElement {
  const base = useMediaBase();
  const { messageId } = useMessageContext();
  /* Each picture made here, the latest last; `viewing` shows it instead of editing it. */
  const [made, setMade] = useState<AreaResult[]>([]);
  const [viewing, setViewing] = useState(false);
  const last: AreaResult | undefined = made[made.length - 1];
  const before: AreaResult | undefined = made[made.length - 2];
  const lastImage = useProtectedImage(last ? toAbsoluteFilePath(last.path, base) : undefined);
  const beforeImage = useProtectedImage(before ? toAbsoluteFilePath(before.path, base) : undefined);
  const original: AreaSource = { src, name, args };
  const source: AreaSource = last
    ? { src: lastImage.url, name: last.filename ?? name, args: last.args }
    : original;
  const onErrorRef = useRef(props.onError);
  onErrorRef.current = props.onError;

  useEffect(() => {
    if (!viewing && last && lastImage.failed) {
      onErrorRef.current();
    }
  }, [viewing, last, lastImage.failed]);

  if (viewing && last) {
    return (
      <Result
        key={last.fileId}
        source={
          before
            ? { src: beforeImage.url, name: before.filename ?? name, args: before.args }
            : original
        }
        result={last}
        details={props.details}
        onContinue={(version) => {
          if (version === 'original') {
            setMade((list) => list.slice(0, -1));
          }
          setViewing(false);
        }}
        onClose={props.onClose}
      />
    );
  }

  const target = last?.fileId ?? fileId;
  const targetMessageId = last ? last.messageId : messageId;
  return (
    <Editor
      {...props}
      key={`${targetMessageId ?? ''}:${target}`}
      fileId={target}
      messageId={targetMessageId}
      source={source}
      /* Back from editing a new picture returns to its result, not to the first picture. */
      onBack={last ? () => setViewing(true) : onBack}
      onContinue={(result) => setMade((list) => [...list, result])}
    />
  );
}
