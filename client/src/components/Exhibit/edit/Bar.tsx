import { useRef, useState } from 'react';
import {
  Input,
  Button,
  Spinner,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogContent,
  OGDialogDescription,
} from '@librechat/client';
import type { TArtifactBuildError } from 'librechat-data-provider';
import type { Edit, Ended } from './useEdit';
import type { SaveFailure } from './save';
import { useSaveShortcut } from '~/components/Workspace/Page/guard';
import useLocalize from '~/hooks/useLocalize';
import { artifactUrl } from '../links';
import { MAX_NOTE } from './save';
import { ENDED } from './useEdit';

const MB = 1024 * 1024;

interface BarProps {
  edit: Edit;
  artifactId: string;
  isChanging: boolean;
  /** Set once saving is over: says why, in place of what the last save met. */
  ended?: Ended;
  /** The files of the version that is edited. */
  files: { path: string }[];
  /** Goes to where an error is. */
  onOpen: (error: TArtifactBuildError) => void;
}

/** Why the files do not build. An error in one of them leads to its line. */
function BuildErrors({
  errors,
  files,
  onOpen,
}: Pick<BarProps, 'files' | 'onOpen'> & { errors: TArtifactBuildError[] }) {
  const localize = useLocalize();
  const placeOf = ({ path, line }: TArtifactBuildError): string =>
    line === undefined
      ? (path ?? '')
      : localize('com_ui_exhibit_editor_line', { 0: path ?? '', 1: String(line) });
  return (
    <div role="alert" className="flex min-w-0 flex-col gap-1">
      <p className="text-text-primary">{localize('com_ui_exhibit_editor_build')}</p>
      <ul className="max-h-32 overflow-y-auto">
        {errors.map((error, index) => (
          <li key={index} className="text-text-secondary wrap-anywhere">
            {files.some(({ path }) => path === error.path) ? (
              <Button
                type="button"
                variant="hyperlink"
                size="bare-xs"
                className="inline"
                onClick={() => onOpen(error)}
              >
                {placeOf(error)}
              </Button>
            ) : (
              error.path && <span>{placeOf(error)}</span>
            )}
            {error.path && ' · '}
            {error.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What went wrong, and what the person can do about a version published meanwhile. */

function Failure({
  edit,

  failure,

  artifactId,

  files,

  onOpen,

  onSaveOnto,
}: {
  edit: Edit;

  files: BarProps['files'];

  onOpen: BarProps['onOpen'];

  failure: SaveFailure;

  artifactId: string;

  onSaveOnto: (newest: number) => void;
}) {
  const localize = useLocalize();

  const [isAsking, setAsking] = useState(false);

  const line = (text: string) => (
    <p role="alert" className="text-text-primary">
      {text}
    </p>
  );

  switch (failure.kind) {
    case 'file_large':
      /** Without the limit, the server named the file. */
      return line(
        edit.limit === undefined
          ? localize('com_ui_exhibit_editor_file_larger', { 0: failure.path })
          : localize('com_ui_exhibit_editor_file_large', {
              0: failure.path,
              1: String(Math.round((edit.limit / MB) * 10) / 10),
            }),
      );
    case 'request_large':
      return line(localize('com_ui_exhibit_editor_request_large'));

    case 'version_large':
      return line(localize('com_ui_exhibit_editor_version_large'));

    case 'blocked':
      return line(localize('com_ui_exhibit_editor_blocked'));

    case 'build':
      return <BuildErrors errors={failure.errors} files={files} onOpen={onOpen} />;

    case 'builder':
      return line(localize('com_ui_exhibit_editor_builder'));

    case 'failed':
      return line(localize('com_ui_exhibit_editor_failed'));
  }

  const { newest, touched } = failure;

  const version = String(newest);

  if (touched.length === 0) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2">
        <p className="text-text-primary">
          {localize('com_ui_exhibit_editor_conflict_free', { 0: version })}
        </p>

        <Button type="button" size="sm" variant="outline" onClick={() => onSaveOnto(newest)}>
          {localize('com_ui_exhibit_editor_save_onto', { 0: version })}
        </Button>
      </div>
    );
  }

  const names = touched.join(', ');

  return (
    <div role="alert" className="flex flex-wrap items-center gap-2">
      <p className="text-text-primary wrap-anywhere">
        {localize('com_ui_exhibit_editor_conflict', { 0: version, 1: names })}
      </p>

      <Button asChild size="sm" variant="outline">
        <a href={artifactUrl(artifactId, newest)} target="_blank" rel="noreferrer">
          {localize('com_ui_exhibit_editor_open_newest', { 0: version })}
        </a>
      </Button>

      <Button type="button" size="sm" variant="outline" onClick={() => setAsking(true)}>
        {localize('com_ui_exhibit_editor_replace')}
      </Button>

      <OGDialog open={isAsking} onOpenChange={setAsking}>
        <OGDialogContent role="alertdialog" showCloseButton={false} className="w-11/12 max-w-md">
          <OGDialogHeader>
            <OGDialogTitle className="wrap-anywhere">
              {localize('com_ui_exhibit_editor_replace_title', { 0: names, 1: version })}
            </OGDialogTitle>

            <OGDialogDescription>
              {localize('com_ui_exhibit_editor_replace_info', { 0: version })}
            </OGDialogDescription>
          </OGDialogHeader>

          <OGDialogFooter>
            <OGDialogClose asChild>
              <Button type="button" variant="outline">
                {localize('com_ui_cancel')}
              </Button>
            </OGDialogClose>

            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                setAsking(false);

                onSaveOnto(newest);
              }}
            >
              {localize('com_ui_exhibit_editor_replace_confirm')}
            </Button>
          </OGDialogFooter>
        </OGDialogContent>
      </OGDialog>
    </div>
  );
}

/**

 * Above the text while editing: what is changed, a note, and saving all of it as one version.

 * Saving waits while an agent changes the artifact.

 */

export default function Bar({
  edit,

  artifactId,

  isChanging,

  files,

  ended,

  onOpen,
}: BarProps) {
  const localize = useLocalize();

  const form = useRef<HTMLFormElement>(null);

  const [note, setNote] = useState('');

  const { draft, changed, failure, isSaving } = edit;

  const canSave = !ended && changed.length > 0 && !isSaving && !isChanging;

  useSaveShortcut(form, draft !== undefined, !canSave);

  if (!draft) {
    return null;
  }

  /** The note goes with what is sent. One typed since stays for the next version. */
  const save = (onto?: number) =>
    void edit.save(note, onto, () => setNote((current) => (current === note ? '' : current)));

  const status = () => {
    if (isChanging && !ended) {
      return localize('com_ui_exhibit_editor_waiting');
    }
    return changed.length > 0
      ? localize('com_ui_exhibit_editor_changed', { count: changed.length })
      : localize('com_ui_exhibit_editor_editing', { 0: String(draft.from) });
  };

  /**
   * Beside the buttons on a wide panel, in a row below them on a narrow one. It is placed twice, of
   * which one is displayed, so that the keyboard goes through the bar in the order it is seen in.
   * What was typed waits here for when saving is possible again.
   */
  const noteField = (isBelow: boolean) =>
    !ended && (
      <Input
        value={note}
        maxLength={MAX_NOTE}
        onChange={(event) => setNote(event.target.value)}
        placeholder={localize('com_ui_exhibit_editor_note')}
        aria-label={localize('com_ui_exhibit_editor_note')}
        className={
          isBelow
            ? 'h-8 basis-full @md/exhibit:hidden'
            : 'h-8 min-w-32 flex-1 @max-md/exhibit:hidden'
        }
      />
    );

  return (
    <div className="border-border-light flex shrink-0 flex-col gap-2 border-b px-3 py-2 text-xs">
      <form
        ref={form}
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();

          if (canSave) {
            save();
          }
        }}
      >
        <span role="status" className="text-text-secondary">
          {status()}
          {/* An older version stays as it is: what is saved becomes the newest one. */}
          {draft.from !== draft.base &&
            ` · ${localize('com_ui_exhibit_editor_older', { 0: String(draft.base) })}`}
        </span>

        {noteField(false)}

        {/* They wrap together, and stay at the end also with no note field beside them. */}
        <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={edit.drop} disabled={isSaving}>
            {localize(
              changed.length > 0 ? 'com_ui_exhibit_editor_discard' : 'com_ui_exhibit_editor_stop',
            )}
          </Button>

          <Button type="submit" size="sm" variant="submit" disabled={!canSave} aria-busy={isSaving}>
            {isSaving && <Spinner className="size-4" aria-hidden="true" />}

            {localize('com_ui_save')}
          </Button>
        </div>

        {noteField(true)}
      </form>

      {ended && (
        <p role="alert" className="text-text-primary">
          {localize(ENDED[ended])}
        </p>
      )}

      {!ended && failure && (
        <Failure
          edit={edit}
          failure={failure}
          files={files}
          onOpen={onOpen}
          artifactId={artifactId}
          onSaveOnto={save}
        />
      )}
    </div>
  );
}
