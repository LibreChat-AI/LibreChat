import React, { useMemo, useState, useEffect, useRef, useCallback, useContext } from 'react';
import debounce from 'lodash/debounce';
import MonacoEditor from '@monaco-editor/react';
import {
  ThemeContext,
  highContrastDarkTheme,
  highContrastLightTheme,
  useRemScale,
  useToastContext,
} from '@librechat/client';
import type { Monaco } from '@monaco-editor/react';
import type { IThemeRGB } from '@librechat/client';
import type { editor } from 'monaco-editor';
import type { Artifact } from '~/common';
import {
  isSavedText,
  recordSave,
  useCodeState,
  useMutationState,
  resolveServerContent,
} from '~/Providers/EditorContext';
import { normalizeArtifactType } from '~/utils/artifacts';
import { getResponseStatus } from '~/utils/errors';
import { useArtifactsContext } from '~/Providers';
import { useEditArtifact } from '~/data-provider';
import useLocalize from '~/hooks/useLocalize';

/** Monaco's font size, in baseline pixels. */
const EDITOR_FONT_SIZE = 13;

const LANG_MAP: Record<string, string> = {
  javascript: 'javascript',
  typescript: 'typescript',
  python: 'python',
  css: 'css',
  json: 'json',
  markdown: 'markdown',
  html: 'html',
  xml: 'xml',
  sql: 'sql',
  yaml: 'yaml',
  shell: 'shell',
  bash: 'shell',
  tsx: 'typescript',
  jsx: 'javascript',
  c: 'c',
  cpp: 'cpp',
  java: 'java',
  go: 'go',
  rust: 'rust',
  kotlin: 'kotlin',
  swift: 'swift',
  php: 'php',
  ruby: 'ruby',
  r: 'r',
  lua: 'lua',
  scala: 'scala',
  perl: 'perl',
};

const TYPE_MAP: Record<string, string> = {
  'text/html': 'html',
  'application/vnd.react': 'typescript',
  'text/markdown': 'markdown',
  'text/plain': 'plaintext',
  'application/vnd.mermaid': 'markdown',
};

const HIGH_CONTRAST_LIGHT_EDITOR_THEME = 'librechat-high-contrast-light';
const HIGH_CONTRAST_DARK_EDITOR_THEME = 'librechat-high-contrast-dark';

/** Monaco's stock `vs-dark` canvas. `@monaco-editor/react` renders its loading
 *  view transparent, so the wrapper has to paint whatever the active Monaco
 *  theme paints or the Code tab flashes the wrong color before the editor
 *  mounts. The contrast themes take their canvas from the semantic palettes
 *  below; this one belongs to a Monaco built-in, so no LibreChat role names it
 *  and no theme can move it. */
const STANDARD_EDITOR_BACKGROUND = '#1e1e1e';

const toHexColor = (palette: IThemeRGB, token: keyof IThemeRGB): string => {
  const value = palette[token];
  if (value == null) {
    throw new Error(`Missing Monaco theme token: ${token}`);
  }

  const channels = value.split(/\s+/).map((channel) => Number(channel));
  if (channels.length !== 3 || channels.some((channel) => !Number.isInteger(channel))) {
    throw new Error(`Invalid Monaco theme token: ${token}`);
  }

  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
};

const createHighContrastEditorTheme = (
  palette: IThemeRGB,
  base: 'vs' | 'vs-dark',
  backgroundToken: keyof IThemeRGB,
): editor.IStandaloneThemeData => {
  const color = (token: keyof IThemeRGB) => toHexColor(palette, token);
  const syntax = (token: keyof IThemeRGB) => color(token).slice(1);

  return {
    base,
    inherit: false,
    rules: [
      { token: '', foreground: syntax('rgb-syntax-text') },
      { token: 'identifier', foreground: syntax('rgb-syntax-text') },
      { token: 'comment', foreground: syntax('rgb-syntax-comment') },
      { token: 'meta', foreground: syntax('rgb-syntax-meta') },
      { token: 'annotation', foreground: syntax('rgb-syntax-meta') },
      { token: 'delimiter', foreground: syntax('rgb-syntax-meta') },
      { token: 'predefined', foreground: syntax('rgb-syntax-builtin') },
      { token: 'class', foreground: syntax('rgb-syntax-builtin') },
      { token: 'keyword', foreground: syntax('rgb-syntax-keyword') },
      { token: 'literal', foreground: syntax('rgb-syntax-keyword') },
      { token: 'string', foreground: syntax('rgb-syntax-string') },
      { token: 'regexp', foreground: syntax('rgb-syntax-string') },
      { token: 'variable', foreground: syntax('rgb-syntax-attr') },
      { token: 'number', foreground: syntax('rgb-syntax-attr') },
      { token: 'type', foreground: syntax('rgb-syntax-attr') },
      { token: 'attribute.name', foreground: syntax('rgb-syntax-attr') },
      { token: 'tag', foreground: syntax('rgb-syntax-title') },
      { token: 'symbol', foreground: syntax('rgb-syntax-title') },
    ],
    colors: {
      'editor.background': color(backgroundToken),
      'editor.foreground': color('rgb-syntax-text'),
      'editorLineNumber.foreground': color('rgb-text-secondary'),
      'editorLineNumber.activeForeground': color('rgb-text-primary'),
      'editorCursor.foreground': color('rgb-ring-primary'),
      /** These palettes have no mid-tones, so a focused selection inverts the
       *  canvas exactly as `::selection` does in `client/src/style.css` — 21:1,
       *  and the only treatment that works without the perimeter the selected
       *  surfaces rely on elsewhere. The weaker emphases (unfocused selection,
       *  matching occurrences, other find hits) share `surface-hover-alt` so
       *  they never outshout the focused one; the current find match is told
       *  apart by its ink `findMatchBorder`. */
      'editor.selectionBackground': color('rgb-text-primary'),
      'editor.selectionForeground': color('rgb-surface-primary'),
      'editor.inactiveSelectionBackground': color('rgb-surface-hover-alt'),
      'editor.selectionHighlightBackground': color('rgb-surface-hover-alt'),
      'editor.lineHighlightBackground': color('rgb-surface-hover'),
      'editor.findMatchBackground': color('rgb-surface-hover-alt'),
      'editor.findMatchBorder': color('rgb-border-heavy'),
      'editor.findMatchHighlightBackground': color('rgb-surface-hover-alt'),
      'editorWidget.background': color('rgb-surface-dialog'),
      'editorWidget.border': color('rgb-border-medium'),
      'input.background': color('rgb-surface-primary'),
      'input.foreground': color('rgb-text-primary'),
      'input.border': color('rgb-border-medium'),
      focusBorder: color('rgb-ring-primary'),
      'editorIndentGuide.background1': color('rgb-border-light'),
      'editorIndentGuide.activeBackground1': color('rgb-border-heavy'),
      'scrollbarSlider.background': color('rgb-border-light'),
      'scrollbarSlider.hoverBackground': color('rgb-border-heavy'),
      'scrollbarSlider.activeBackground': color('rgb-border-xheavy'),
    },
  };
};

const highContrastLightEditorTheme = createHighContrastEditorTheme(
  highContrastLightTheme,
  'vs',
  'rgb-surface-primary-alt',
);
const highContrastDarkEditorTheme = createHighContrastEditorTheme(
  highContrastDarkTheme,
  'vs-dark',
  'rgb-presentation',
);

/** Theme name paired with the canvas it paints, so the wrapper behind the
 *  editor and the editor itself can never disagree. */
type EditorAppearance = { theme: string; background: string };

const standardEditorAppearance: EditorAppearance = {
  theme: 'vs-dark',
  background: STANDARD_EDITOR_BACKGROUND,
};
const highContrastLightEditorAppearance: EditorAppearance = {
  theme: HIGH_CONTRAST_LIGHT_EDITOR_THEME,
  background: highContrastLightEditorTheme.colors['editor.background'],
};
const highContrastDarkEditorAppearance: EditorAppearance = {
  theme: HIGH_CONTRAST_DARK_EDITOR_THEME,
  background: highContrastDarkEditorTheme.colors['editor.background'],
};

type ArtifactEditTarget = {
  artifactId: string;
  messageId: string;
  index: number;
};

type PendingUpdate = ArtifactEditTarget & {
  code: string;
  original: string;
};

type ArtifactMutationVars = {
  messageId: string;
  index: number;
  original: string;
  updated: string;
};

function getMonacoLanguage(type?: string, language?: string): string {
  if (language && LANG_MAP[language]) {
    return LANG_MAP[language];
  }
  return TYPE_MAP[normalizeArtifactType(type ?? '')] ?? 'plaintext';
}

function getArtifactEditTarget(artifact: Artifact): ArtifactEditTarget | null {
  if (artifact.index == null) {
    return null;
  }

  return {
    artifactId: artifact.id,
    messageId: artifact.messageId ?? '',
    index: artifact.index,
  };
}

function isSameArtifactTarget(left: ArtifactEditTarget, right: ArtifactEditTarget): boolean {
  return (
    left.artifactId === right.artifactId &&
    left.messageId === right.messageId &&
    left.index === right.index
  );
}

function isSameMutationTarget(target: ArtifactEditTarget, vars: ArtifactMutationVars): boolean {
  return target.messageId === vars.messageId && target.index === vars.index;
}

export const ArtifactCodeEditor = function ArtifactCodeEditor({
  artifact,
  monacoRef,
  readOnly: externalReadOnly,
}: {
  artifact: Artifact;
  monacoRef: React.MutableRefObject<editor.IStandaloneCodeEditor | null>;
  readOnly?: boolean;
}) {
  const { showToast } = useToastContext();
  const localize = useLocalize();
  const { resolvedMode, highContrast } = useContext(ThemeContext);
  const { isSubmitting } = useArtifactsContext();
  const readOnly = (externalReadOnly ?? false) || isSubmitting;
  const {
    currentCode,
    codeArtifactId,
    retainedCode,
    setCurrentCode,
    rejectedCode,
    setRejectedCode,
    clearCode,
    codeSession,
    typedCode,
    draftBases,
    savedContent,
  } = useCodeState();
  /* The pane is remounted when it changes hosts (side panel, mobile sheet,
   * undocked window). The buffer outlives that remount, so unsaved text is
   * restored here instead of falling back to the persisted content. An edit
   * another artifact displaced from the active slot is retained under this
   * artifact, so coming back to it lands on its own unsaved text too. The
   * same resolution serves the preview and the export, so every surface of
   * the artifact shows one text. */
  const restoredCode = codeArtifactId === artifact.id ? currentCode : retainedCode[artifact.id];
  const [currentUpdate, setCurrentUpdate] = useState<string | null>(null);
  const { isMutating } = useMutationState();
  const artifactRef = useRef(artifact);
  const isMutatingRef = useRef(isMutating);
  const currentUpdateRef = useRef(currentUpdate);
  const setCurrentCodeRef = useRef(setCurrentCode);
  const rejectedCodeRef = useRef(rejectedCode);
  const pendingUpdateRef = useRef<PendingUpdate | null>(null);
  const runMutationRef = useRef<(code: string, original?: string) => void>(() => {});
  /** Read by the mount effect below, which must not re-run as the user types. */
  const restoredCodeRef = useRef(restoredCode);
  /* The session a save was started in. Its callbacks outlive the editor, so
   * they compare this against the live session before touching the buffer or
   * submitting a queued edit: both belong to whoever is editing now, and a
   * pane the user closed is not it. The save itself is left alone — it is the
   * request's to finish, and `isMutating` reports it until it does. */
  const mutationSessionRef = useRef(codeSession.current);
  /* The artifact a save was started for. Its callbacks answer later, by which
   * time the user may have selected another artifact, and a rejection belongs
   * to the text that was refused rather than to whatever is on screen when
   * the refusal lands. */
  const mutationArtifactIdRef = useRef<string | null>(null);
  /* The buffer this instance inherited at mount, and whether it has been
   * dealt with. It is the oldest text in play: anything the user types here
   * supersedes it, so both the drain and the queue consult these. */
  const inheritedBufferRef = useRef<string | null>(restoredCode ?? null);
  const drainedBufferRef = useRef<string | null>(null);
  const isStaleSession = () => codeSession.current !== mutationSessionRef.current;
  /* A queued edit may be older than what is typed by now, here or in a later editor. */
  const newestCode = (pending: PendingUpdate) =>
    typedCode.current[pending.artifactId] ?? pending.code;

  const editArtifact = useEditArtifact({
    onMutate: (vars) => {
      isMutatingRef.current = true;
      currentUpdateRef.current = vars.updated;
      setCurrentUpdate(vars.updated);
    },
    onSuccess: (data, vars) => {
      currentUpdateRef.current = null;
      /* What the server now holds is true whoever is editing, so it is
       * recorded before the session check below. */
      const savedArtifactId = mutationArtifactIdRef.current ?? artifactRef.current.id;
      const revision = data.artifactRevisions?.[vars.index];
      const draft = draftBases.current[savedArtifactId];
      if (draft && draft !== 'conflict' && draft.revision === vars.revision && revision != null) {
        if (draft.code === vars.updated) {
          delete draftBases.current[savedArtifactId];
        } else {
          draftBases.current[savedArtifactId] = { ...draft, original: vars.updated, revision };
        }
      }
      recordSave(savedContent, savedArtifactId, vars.original, vars.updated, revision);
      /* A save that outlived its session reports to nobody: the buffer and any
       * queued edit belong to whoever is editing now. */
      if (isStaleSession()) {
        return;
      }
      const pending = pendingUpdateRef.current;
      pendingUpdateRef.current = null;
      setCurrentUpdate(null);
      /* Only this save's own artifact is cleared: another artifact's refusal
       * is still a refusal. */
      setRejectedCode(undefined, savedArtifactId);
      const currentTarget = getArtifactEditTarget(artifactRef.current);
      if (
        pending == null ||
        currentTarget == null ||
        !isSameArtifactTarget(pending, currentTarget)
      ) {
        return;
      }

      const code = newestCode(pending);
      const original = isSameMutationTarget(pending, vars) ? vars.updated : pending.original;
      if (code.length > 0 && code.trim() !== original.trim()) {
        setCurrentCodeRef.current(code, artifactRef.current.id);
        runMutationRef.current(code, original);
      }
    },
    onError: (error) => {
      const attempted = currentUpdateRef.current;
      currentUpdateRef.current = null;
      if (isStaleSession()) {
        return;
      }
      const status = getResponseStatus(error);
      const owner = mutationArtifactIdRef.current ?? artifactRef.current.id;
      const draft = draftBases.current[owner];
      /* A reply can change the text without moving the revision. The server
       * then refuses the original instead, which is the same conflict. */
      const moved =
        draft != null &&
        draft !== 'conflict' &&
        artifactRef.current.id === owner &&
        artifactRef.current.content !== draft.original;
      if (status === 409 || (status === 400 && moved)) {
        draftBases.current[owner] = 'conflict';
        if (artifactRef.current.id === owner) {
          debouncedMutation.cancel();
        }
        if (pendingUpdateRef.current?.artifactId === owner) {
          pendingUpdateRef.current = null;
        }
        setCurrentUpdate(null);
        showToast({ status: 'error', message: localize('com_ui_artifact_save_conflict') });
        return;
      }
      const pending = pendingUpdateRef.current;
      pendingUpdateRef.current = null;

      if (status === 400 && attempted != null) {
        setRejectedCode(attempted, owner);
      }
      setCurrentUpdate(null);

      const currentTarget = getArtifactEditTarget(artifactRef.current);
      if (
        pending == null ||
        currentTarget == null ||
        !isSameArtifactTarget(pending, currentTarget)
      ) {
        return;
      }

      const code = newestCode(pending);
      if (code.length > 0 && code.trim() !== pending.original.trim()) {
        setCurrentCodeRef.current(code, artifactRef.current.id);
        runMutationRef.current(code, pending.original);
      }
    },
  });

  const editArtifactRef = useRef(editArtifact);
  const prevContentRef = useRef(artifact.content ?? '');
  const prevArtifactId = useRef(artifact.id);
  const prevRevision = useRef(artifact.revision);
  const prevReadOnly = useRef(readOnly);

  artifactRef.current = artifact;
  isMutatingRef.current = isMutating;
  currentUpdateRef.current = currentUpdate;
  editArtifactRef.current = editArtifact;
  setCurrentCodeRef.current = setCurrentCode;
  rejectedCodeRef.current = rejectedCode;
  restoredCodeRef.current = restoredCode;

  const runMutation = useCallback(
    (code: string, originalOverride?: string) => {
      const art = artifactRef.current;
      const target = getArtifactEditTarget(art);
      const draft = draftBases.current[art.id];
      if (readOnly || target == null || draft === 'conflict') {
        return;
      }

      /* An empty editor is not an instruction to delete the artifact. Typing
       * never saves it — a user who selects all and deletes is mid-edit — and
       * the paths that resubmit retained text must not turn that into a
       * deletion just because the pane changed hosts or the user came back to
       * the artifact. The rule belongs here, with the rest of what decides
       * whether a request goes out. */
      if (code.length === 0) {
        return;
      }

      /* What an edit replaces is whatever the last save wrote, and the
       * registry catches up only when the edited message propagates — so
       * every path that sends text (a keystroke's debounce, a queued edit, a
       * buffer inherited at mount, one restored on the way back to an
       * artifact) rebases here rather than each remembering to. Sending a
       * registry that has not caught up has the endpoint refuse the newest
       * text, and three of those paths have had to learn that separately. */
      const original =
        draft?.original ??
        (art.revision == null ? originalOverride : undefined) ??
        resolveServerContent(savedContent, art.id, art.content, art.revision) ??
        '';
      /* Anything this instance sends is newer than the buffer it inherited at
       * mount, so that older text stops being a candidate for the drain —
       * whether this goes out now or waits behind a running save. Left in
       * play, it would be sent once this one lands and would quietly put the
       * user's edit back the way it was. The drain itself passes the
       * inherited text, which is how it stays exempt. */
      if (inheritedBufferRef.current !== code) {
        drainedBufferRef.current = inheritedBufferRef.current;
      }
      if (isMutatingRef.current) {
        pendingUpdateRef.current = {
          ...target,
          code,
          original,
        };
        return;
      }

      const isNotOriginal = code.trim() !== original.trim();
      const isNotRepeated =
        currentUpdateRef.current == null ? true : code.trim() !== currentUpdateRef.current.trim();

      if (!isNotOriginal || !isNotRepeated) {
        return;
      }

      const rejected = rejectedCodeRef.current[art.id];
      if (rejected != null && code.trim() === rejected.trim()) {
        return;
      }

      mutationSessionRef.current = codeSession.current;
      mutationArtifactIdRef.current = target.artifactId;
      setCurrentCodeRef.current(code, art.id);
      editArtifactRef.current.mutate({
        ...(art.revision != null && {
          revision:
            draft?.revision ?? Math.max(art.revision, savedContent.current[art.id]?.revision ?? 0),
        }),
        index: target.index,
        messageId: target.messageId,
        original,
        updated: code,
      });
    },
    [codeSession, draftBases, readOnly, savedContent],
  );

  runMutationRef.current = runMutation;

  /** The value this component last wrote into the model, held until the change
   *  event it produces arrives. */
  const programmaticValueRef = useRef<string | null>(null);
  const writeModelValue = useCallback(
    (ed: editor.IStandaloneCodeEditor, value: string, keepView = false) => {
      const model = ed.getModel();
      if (!model || model.getValue() === value) {
        return;
      }
      const view = keepView ? ed.saveViewState() : null;
      programmaticValueRef.current = value;
      model.setValue(value);
      if (view) {
        ed.restoreViewState(view);
      }
    },
    [],
  );

  const debouncedMutation = useMemo(
    () =>
      debounce((code: string) => {
        runMutationRef.current(code);
      }, 500),
    [],
  );

  useEffect(() => {
    return () => debouncedMutation.cancel();
  }, [artifact.id, debouncedMutation]);

  /* A generation shows the persisted content and drops the debounce of an edit
   * it interrupts. When editing becomes available again, unsaved text comes
   * back and is sent; without any, the persisted content stays. A selection
   * change in the same commit restores its own text below. */
  useEffect(() => {
    const resumed = prevReadOnly.current && !readOnly;
    prevReadOnly.current = readOnly;
    if (!resumed || artifact.id !== prevArtifactId.current) {
      return;
    }
    const restored = restoredCodeRef.current;
    const unsaved =
      restored != null && !isSavedText(savedContent, artifact.id, restored) ? restored : undefined;
    const nextValue = unsaved ?? artifact.content;
    const ed = monacoRef.current;
    if (ed && nextValue != null) {
      writeModelValue(ed, nextValue);
      prevContentRef.current = nextValue;
    }
    if (unsaved != null) {
      drainedBufferRef.current = inheritedBufferRef.current;
      runMutationRef.current(unsaved);
    }
  }, [readOnly, artifact.id, artifact.content, savedContent, monacoRef, writeModelValue]);

  /* A remount cancels the debounce mid-flight, so text the user typed just
   * before the pane changed hosts lives in the buffer and has never been sent.
   * The request its previous instance started keeps its own callbacks — React
   * Query holds them on the mutation, not on the observer — so this instance
   * must not guess at that request's state or resubmit against an `original`
   * it may already have replaced. It waits for the shared flag to go idle and
   * submits then, once.
   *
   * Only the buffer this instance inherited at mount is drained. A buffer
   * picked up by navigating back to an artifact belongs to an editor that is
   * still alive and will send it itself; submitting it here would race that
   * editor's own `setValue`.
   *
   * A read-only editor cannot save, so nothing is drained while a response is
   * generating: the buffer stays in play and goes out once editing returns. */
  useEffect(() => {
    if (isMutating || readOnly) {
      return;
    }

    /* An edit typed while a save was in flight is queued here, and normally
     * the callbacks of that save send it. Those callbacks belong to whichever
     * editor started it, so when the save was started by a previous session
     * nobody else will: this editor sends its own queued edit as soon as the
     * pipeline is idle.
     *
     * What that edit replaces is whatever the last save wrote, which is not
     * necessarily `artifact.content` yet — the registry catches up when the
     * edited message propagates. Sending either the content captured when the
     * edit was queued or a registry that has not caught up has the endpoint
     * reject the newest text, so the request's own record decides. */
    const queued = pendingUpdateRef.current;
    if (queued != null) {
      pendingUpdateRef.current = null;
      const currentTarget = getArtifactEditTarget(artifactRef.current);
      if (currentTarget != null && isSameArtifactTarget(queued, currentTarget)) {
        const original =
          resolveServerContent(
            savedContent,
            currentTarget.artifactId,
            artifactRef.current.content,
            artifactRef.current.revision,
          ) ?? queued.original;
        const code = typedCode.current[queued.artifactId] ?? queued.code;
        if (code.length > 0 && code.trim() !== original.trim()) {
          setCurrentCodeRef.current(code, artifactRef.current.id);
          runMutationRef.current(code, original);
          return;
        }
      }
    }

    const inherited = inheritedBufferRef.current;
    if (
      inherited == null ||
      drainedBufferRef.current === inherited ||
      artifactRef.current.id !== prevArtifactId.current
    ) {
      return;
    }
    const inheritedTarget = getArtifactEditTarget(artifactRef.current);
    const inheritedOriginal =
      resolveServerContent(
        savedContent,
        artifactRef.current.id,
        artifactRef.current.content,
        artifactRef.current.revision,
      ) ?? '';
    if (inherited === inheritedOriginal) {
      return;
    }
    drainedBufferRef.current = inherited;
    const ed = monacoRef.current;
    /* Text this tab already saved is not unsaved: when the server has moved
     * past it since, the newer content is what the pane shows, and nothing is
     * sent on the user's behalf. */
    if (isSavedText(savedContent, artifactRef.current.id, inherited)) {
      clearCode(artifactRef.current.id);
      prevContentRef.current = inheritedOriginal;
      if (ed) {
        writeModelValue(ed, inheritedOriginal);
      }
      return;
    }
    prevContentRef.current = inherited;
    if (ed) {
      writeModelValue(ed, inherited);
    }
    const rejected = rejectedCodeRef.current[artifactRef.current.id];
    if (inheritedTarget != null && rejected != null && inherited.trim() === rejected.trim()) {
      return;
    }
    runMutationRef.current(inherited, inheritedOriginal);
  }, [isMutating, readOnly, savedContent, typedCode, clearCode, monacoRef, writeModelValue]);

  /* The registry reaching this tab's last save ends the lag, so a later
   * change elsewhere (even back to an earlier value) is read as the truth. */
  useEffect(() => {
    resolveServerContent(savedContent, artifact.id, artifact.content, artifact.revision);
  }, [artifact.id, artifact.content, artifact.revision, savedContent]);

  /**
   * Streaming: use model.applyEdits() to append new content.
   * Unlike setValue/pushEditOperations, applyEdits preserves existing
   * tokens so syntax highlighting doesn't flash during updates.
   */
  useEffect(() => {
    const ed = monacoRef.current;
    if (!ed || !readOnly) {
      return;
    }
    const newContent = artifact.content ?? '';
    const prev = prevContentRef.current;

    if (newContent === prev) {
      return;
    }

    const model = ed.getModel();
    if (!model) {
      return;
    }

    if (newContent.startsWith(prev) && prev.length > 0) {
      const appended = newContent.slice(prev.length);
      const endPos = model.getPositionAt(model.getValueLength());
      model.applyEdits([
        {
          range: {
            startLineNumber: endPos.lineNumber,
            startColumn: endPos.column,
            endLineNumber: endPos.lineNumber,
            endColumn: endPos.column,
          },
          text: appended,
        },
      ]);
    } else {
      model.setValue(newContent);
    }

    prevContentRef.current = newContent;
    ed.revealLine(model.getLineCount());
  }, [artifact.content, readOnly, monacoRef]);

  /* Selecting another artifact and coming back has to land on this artifact's
   * own text: its unsaved buffer when it has one, the persisted content
   * otherwise. Writing the persisted content over a retained edit would queue
   * that content behind the edit and quietly undo it.
   *
   * A retained buffer is also sent here. Its own debounce was cancelled when
   * the selection moved away, so this is where that edit finally becomes a
   * save — and it is sent for the artifact it belongs to, which is the one on
   * screen again. The rejection marker is deliberately left alone: it names
   * the artifact it was recorded for, so it cannot suppress this artifact's
   * save, and dropping it here would let this resend put the one text the
   * endpoint already refused back on the wire.
   *
   * The artifact on screen follows a change made elsewhere the same way, unless
   * it holds unsaved text: that stays, and its save reports the conflict. This
   * tab's own save coming back is not such a change, even when the server
   * normalized it, so it never touches the text under the cursor. */
  useEffect(() => {
    const switched = artifact.id !== prevArtifactId.current;
    const landed =
      artifact.revision != null &&
      artifact.revision !== prevRevision.current &&
      artifact.revision === savedContent.current[artifact.id]?.revision;
    prevArtifactId.current = artifact.id;
    prevRevision.current = artifact.revision;
    if (!switched && (readOnly || landed)) {
      return;
    }
    if (switched) {
      pendingUpdateRef.current = null;
      /* The inherited text belongs to the artifact that was left. */
      drainedBufferRef.current = inheritedBufferRef.current;
    }
    const server = resolveServerContent(
      savedContent,
      artifact.id,
      artifact.content,
      artifact.revision,
    );
    /* A retained copy of text this tab already saved is not an edit to send:
     * the server's content is the artifact's text again. */
    const stale =
      restoredCodeRef.current != null &&
      restoredCodeRef.current !== server &&
      isSavedText(savedContent, artifact.id, restoredCodeRef.current);
    if (stale) {
      clearCode(artifact.id);
      drainedBufferRef.current = inheritedBufferRef.current;
    }
    const restored = stale ? undefined : restoredCodeRef.current;
    if (restored != null && !switched) {
      return;
    }
    const nextValue = restored ?? server;
    prevContentRef.current = nextValue ?? '';
    const ed = monacoRef.current;
    if (ed && nextValue != null) {
      writeModelValue(ed, nextValue, !switched);
    }
    /* `runMutation` decides what this replaces, and refuses text that would
     * change nothing or that the endpoint already rejected. */
    if (restored != null) {
      runMutationRef.current(restored);
    }
  }, [
    artifact.id,
    artifact.content,
    artifact.revision,
    readOnly,
    savedContent,
    clearCode,
    monacoRef,
    writeModelValue,
  ]);

  /* Monaco reports a write this component made through `onChange` like any
   * other edit. Treating it as typing would key the shared buffer to the
   * artifact now on screen and drop the unsaved text another artifact is
   * holding, so the value written here is recognised and consumed. */
  const handleChange = useCallback(
    (value: string | undefined) => {
      if (value === undefined) {
        return;
      }
      const programmatic = programmaticValueRef.current;
      programmaticValueRef.current = null;
      if (readOnly) {
        return;
      }
      prevContentRef.current = value;
      if (programmatic != null && value === programmatic) {
        return;
      }
      const art = artifactRef.current;
      const previous = draftBases.current[art.id];
      if (art.revision != null) {
        /* A pending draft can advance past its own save, but a refetch during
         * the debounce must never give it permission to replace another edit. */
        draftBases.current[art.id] =
          previous && previous !== 'conflict'
            ? { ...previous, code: value }
            : {
                original:
                  resolveServerContent(savedContent, art.id, art.content, art.revision) ?? '',
                revision: Math.max(art.revision, savedContent.current[art.id]?.revision ?? 0),
                code: value,
              };
      } else {
        delete draftBases.current[art.id];
      }
      setCurrentCode(value, art.id);
      /* What is typed is newer than the buffer inherited at mount, so that one
       * is not to be put back over it. */
      drainedBufferRef.current = inheritedBufferRef.current;
      typedCode.current[art.id] = value;
      if (value.length > 0) {
        debouncedMutation(value);
        return;
      }
      /* An empty editor is never sent, and it supersedes the text still waiting
       * to be: left in place, that text would save and refill the editor. */
      debouncedMutation.cancel();
      pendingUpdateRef.current = null;
    },
    [typedCode, draftBases, readOnly, debouncedMutation, savedContent, setCurrentCode],
  );

  /**
   * Disable all validation — this is an artifact viewer/editor, not an IDE.
   * Note: these are global Monaco settings that affect all editor instances on the page.
   * The `as unknown` cast is required because monaco-editor v0.55 types `.languages.typescript`
   * as `{ deprecated: true }` while the runtime API is fully functional.
   */
  const handleBeforeMount = useCallback((monaco: Monaco) => {
    monaco.editor.defineTheme(HIGH_CONTRAST_LIGHT_EDITOR_THEME, highContrastLightEditorTheme);
    monaco.editor.defineTheme(HIGH_CONTRAST_DARK_EDITOR_THEME, highContrastDarkEditorTheme);

    const { typescriptDefaults, javascriptDefaults, JsxEmit } = monaco.languages
      .typescript as unknown as {
      typescriptDefaults: {
        setDiagnosticsOptions: (o: {
          noSemanticValidation: boolean;
          noSyntaxValidation: boolean;
        }) => void;
        setCompilerOptions: (o: {
          allowNonTsExtensions: boolean;
          allowJs: boolean;
          jsx: number;
        }) => void;
      };
      javascriptDefaults: {
        setDiagnosticsOptions: (o: {
          noSemanticValidation: boolean;
          noSyntaxValidation: boolean;
        }) => void;
        setCompilerOptions: (o: {
          allowNonTsExtensions: boolean;
          allowJs: boolean;
          jsx: number;
        }) => void;
      };
      JsxEmit: { React: number };
    };
    const diagnosticsOff = { noSemanticValidation: true, noSyntaxValidation: true };
    const compilerBase = { allowNonTsExtensions: true, allowJs: true, jsx: JsxEmit.React };
    typescriptDefaults.setDiagnosticsOptions(diagnosticsOff);
    javascriptDefaults.setDiagnosticsOptions(diagnosticsOff);
    typescriptDefaults.setCompilerOptions(compilerBase);
    javascriptDefaults.setCompilerOptions(compilerBase);
  }, []);

  const handleMount = useCallback(
    (ed: editor.IStandaloneCodeEditor) => {
      monacoRef.current = ed;
      prevContentRef.current = ed.getModel()?.getValue() ?? artifact.content ?? '';
      if (readOnly) {
        const model = ed.getModel();
        if (model) {
          ed.revealLine(model.getLineCount());
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [monacoRef],
  );

  const language = getMonacoLanguage(artifact.type, artifact.language);
  let editorAppearance = standardEditorAppearance;
  if (highContrast) {
    editorAppearance =
      resolvedMode === 'dark'
        ? highContrastDarkEditorAppearance
        : highContrastLightEditorAppearance;
  }

  /* Monaco renders into a canvas rather than inheriting the root font size, so the
     one size the app cannot scale through CSS has to be computed. Changing the options
     object is enough: the wrapper calls editor.updateOptions when it changes. */
  const remScale = useRemScale();
  const editorOptions = useMemo<editor.IStandaloneEditorConstructionOptions>(
    () => ({
      readOnly,
      minimap: { enabled: false },
      lineNumbers: 'on',
      scrollBeyondLastLine: false,
      fontSize: Math.round(EDITOR_FONT_SIZE * remScale),
      tabSize: 2,
      wordWrap: 'on',
      automaticLayout: true,
      padding: { top: 8 },
      renderLineHighlight: readOnly ? 'none' : 'line',
      cursorStyle: readOnly ? 'underline-thin' : 'line',
      scrollbar: {
        vertical: 'visible',
        horizontal: 'auto',
        verticalScrollbarSize: 8,
        horizontalScrollbarSize: 8,
        useShadows: false,
        alwaysConsumeMouseWheel: false,
      },
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      overviewRulerBorder: false,
      folding: false,
      glyphMargin: false,
      colorDecorators: !readOnly,
      occurrencesHighlight: readOnly ? 'off' : 'singleFile',
      selectionHighlight: !readOnly,
      renderValidationDecorations: readOnly ? 'off' : 'editable',
      quickSuggestions: !readOnly,
      suggestOnTriggerCharacters: !readOnly,
      parameterHints: { enabled: !readOnly },
      hover: { enabled: readOnly ? 'off' : 'on' },
      matchBrackets: readOnly ? 'never' : 'always',
    }),
    [readOnly, remScale],
  );

  if (!artifact.content) {
    return null;
  }

  return (
    <div className="h-full w-full" style={{ backgroundColor: editorAppearance.background }}>
      <MonacoEditor
        height="100%"
        language={readOnly ? 'plaintext' : language}
        theme={editorAppearance.theme}
        defaultValue={restoredCode ?? artifact.content}
        onChange={handleChange}
        beforeMount={handleBeforeMount}
        onMount={handleMount}
        options={editorOptions}
      />
    </div>
  );
};
