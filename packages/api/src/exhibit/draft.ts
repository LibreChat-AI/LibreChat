import type { UncheckedFile, ScriptLimits, SyntaxFault, DraftFile } from './syntax';
import type { ArtifactEdit, EditLimits, EditError } from './edits';
import { checkSyntax, findBlockedScripts } from './syntax';
import { applyEdits } from './edits';

/** Everything one call wants to write, before any of it is stored. */
export interface DraftJob {
  /** New files, and files replaced whole. */
  files: DraftFile[];
  edits: ArtifactEdit[];
  /**
   * Current text of the files that `edits` names. A page that is about to get calls brings its
   * others as well, because they were saved under looser rules.
   */
  sources: ReadonlyMap<string, string>;
  /** Files that `edits` names and that hold no text. */
  binary?: ReadonlySet<string>;
  /** Bytes one edited file may have. */
  fileSize: number;
  /** The files are built before they are saved, which finds every mistake in them. */
  isBuilt?: boolean;
  /** The version has calls. Its pages run no script that is not a classic file of its own. */
  isLive?: boolean;
  limits?: Partial<EditLimits & ScriptLimits>;
}

export type DraftError =
  | EditError
  | { code: 'syntax_error' | 'live_script'; errors: SyntaxFault[] };

export type DraftResult =
  /** `files` holds only what has to be written: edits that change nothing are left out. */
  { ok: true; files: DraftFile[]; unchecked: UncheckedFile[] } | { ok: false; error: DraftError };

/** What the process of a check sends: once that it has started, then a result for each job. */
export type DraftAnswer = 'ready' | DraftResult;

/** Applies the edits, then checks every file the call would write. Pure. */
export function prepareDraft({ files, edits, isBuilt, isLive, ...input }: DraftJob): DraftResult {
  const edited = applyEdits({ ...input, edits });
  if (!edited.ok) {
    return edited;
  }
  const written = [
    ...files,
    ...Array.from(edited.files, ([path, content]): DraftFile => ({ path, content })),
  ];
  if (isBuilt) {
    return { ok: true, files: written, unchecked: [] };
  }
  const { errors, unchecked } = checkSyntax(written, input.limits);
  if (errors.length > 0) {
    return { ok: false, error: { code: 'syntax_error', errors } };
  }
  const paths = new Set(written.map(({ path }) => path));
  const others = Array.from(input.sources, ([path, content]): DraftFile => ({ path, content }));
  const refused = isLive
    ? findBlockedScripts([...written, ...others.filter(({ path }) => !paths.has(path))])
    : [];
  return refused.length > 0
    ? { ok: false, error: { code: 'live_script', errors: refused } }
    : { ok: true, files: written, unchecked };
}
