import { useCallback, useEffect, useId, useRef, useState } from 'react';
import copy from 'copy-to-clipboard';
import * as Ariakit from '@ariakit/react';
import { Check, ChevronDown, Download, Pencil } from 'lucide-react';
import { Button, Spinner, DropdownPopup, RetryableError, useToastContext } from '@librechat/client';
import {
  CopyButton,
  langFromPath,
  DownloadButton,
  useLazyHighlight,
} from '@librechat/chat/components';
import type { TArtifactBuildError, TArtifactVersion } from 'librechat-data-provider';
import type { MenuItemProps } from '~/common/menus';
import type { Edit, Ended } from './edit/useEdit';
import type { Cursor } from './edit/Field';
import { useArtifactFileQuery, useSaveArtifactFileMutation } from '~/data-provider/Exhibits';
import useLoadFailure, { canRetryError } from '~/hooks/useLoadFailure';
import { toEditable, toStored } from './edit/text';
import useLocalize from '~/hooks/useLocalize';
import Field from './edit/Field';
import Loading from './Loading';
import Bar from './edit/Bar';

/**
 * Bytes of a file that is shown, and characters of one that is shown in colors. The text becomes
 * part of LibreChat's own page, so more would slow down the whole chat, whatever an administrator
 * lets people store.
 */
export const SHOWN_SIZE = 1_048_576;
export const COLORED_LENGTH = 131_072;

const DONE_MS = 3_000;

/** Whether something was done a moment ago, which its button shows for as long. */
function useJustDone(): [boolean, () => void] {
  const [isDone, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const mark = () => {
    setDone(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setDone(false), DONE_MS);
  };
  return [isDone, mark];
}

function Copy({ text }: { text: string }) {
  const localize = useLocalize();
  const [isCopied, mark] = useJustDone();
  return (
    <CopyButton
      iconOnly
      isCopied={isCopied}
      label={localize('com_ui_copy_code')}
      onClick={() => {
        copy(text, { format: 'text/plain' });
        mark();
      }}
    />
  );
}

interface FileProps {
  path: string;
  version: number;
  artifactId: string;
}

/** Saves a file of a version on the person's device, and says so if that fails. */
function useSaveFile({ path, version, artifactId }: FileProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { mutate, isLoading } = useSaveArtifactFileMutation(artifactId, version);
  const save = (text?: string, onSuccess?: () => void) =>
    mutate(
      { path, text },
      {
        onSuccess,
        onError: () =>
          showToast({ status: 'error', message: localize('com_ui_exhibit_file_error') }),
      },
    );
  return { save, isLoading };
}

/** `text` is what the person changed and has not saved: it is what they see, so they get it. */
function Save({ text, ...file }: FileProps & { text?: string }) {
  const localize = useLocalize();
  const [isDownloaded, mark] = useJustDone();
  const { save, isLoading } = useSaveFile(file);
  return (
    <DownloadButton
      iconOnly
      isDownloaded={isDownloaded}
      label={localize('com_ui_exhibit_file_download', { 0: file.path })}
      onClick={() => {
        if (!isLoading) {
          save(text, mark);
        }
      }}
    />
  );
}

/** In place of a text that is not shown: the reason, and the file itself. */
function Hidden({ reason, ...file }: FileProps & { reason: string }) {
  const localize = useLocalize();
  const { save, isLoading } = useSaveFile(file);
  return (
    <div className="text-text-secondary flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm">
      <p>{reason}</p>
      <Button
        type="button"
        variant="outline"
        onClick={() => save()}
        disabled={isLoading}
        aria-label={localize('com_ui_exhibit_file_download', { 0: file.path })}
      >
        {isLoading ? (
          <Spinner className="size-4" aria-hidden="true" />
        ) : (
          <Download className="size-4" aria-hidden="true" />
        )}
        {localize('com_ui_download')}
      </Button>
    </div>
  );
}

function Text({ path, text }: { path: string; text: string }) {
  const lang = text.length > COLORED_LENGTH ? 'plaintext' : langFromPath(path);
  const highlighted = useLazyHighlight(text, lang);
  const localize = useLocalize();
  return (
    <pre
      dir="ltr"
      /** Reachable by keyboard, so that it can be scrolled without a mouse. */
      tabIndex={0}
      aria-label={localize('com_ui_exhibit_file_content', { 0: path })}
      className="bg-surface-code-body min-h-0 flex-1 overflow-auto p-4 font-mono text-xs"
    >
      <code className={`hljs language-${lang} !whitespace-pre`}>{highlighted ?? text}</code>
    </pre>
  );
}

const linesOf = (errors: TArtifactBuildError[], path: string): number[] =>
  Array.from(
    new Set(errors.flatMap((error) => (error.path === path && error.line ? [error.line] : []))),
  ).sort((a, b) => a - b);

interface CodeProps {
  artifactId: string;
  version: Pick<TArtifactVersion, 'number' | 'entry' | 'files'>;
  /** The file that was chosen. Another version may not have it, and then shows its entry. */
  path: string | null;
  onChoose: (path: string) => void;
  /** For a person who may change the artifact, and for one with edits that are not saved. */
  edit?: Edit;
  /** Why those can no longer be saved. */
  ended?: Ended;
  /** The newest version, which saving publishes on top of. */
  newest?: number;
  /** An agent is changing the artifact: saving waits. */
  isChanging?: boolean;
}

/** The files of a version as text, one at a time. They are only read here, never run. */
export default function Code({
  artifactId,
  version,
  path,
  onChoose,
  edit,
  ended,
  newest,
  isChanging = false,
}: CodeProps) {
  const localize = useLocalize();
  const menuId = useId();
  const [isOpen, setOpen] = useState(false);
  const [jump, setJump] = useState<(Cursor & { path: string }) | null>(null);
  const land = edit?.land;
  const landInText = useCallback(
    (field: HTMLTextAreaElement) => land?.('text', field) ?? false,
    [land],
  );
  const landAtStart = useCallback(
    (button: HTMLButtonElement | null) => {
      if (button) {
        land?.('start', button);
      }
    },
    [land],
  );
  const { entry, number } = version;
  /** Once saving is over, what is left to read and copy is what the person changed. */
  const files =
    ended && edit ? version.files.filter((one) => edit.changed.includes(one.path)) : version.files;
  const file =
    files.find((one) => one.path === path) ?? files.find((one) => one.path === entry) ?? files[0];
  const isLarge = (file?.size ?? 0) > SHOWN_SIZE;
  /** The draft of this version, while the person edits it. */
  const draft = edit?.draft?.from === number ? edit.draft : undefined;
  /** A changed file is drawn from the draft, also when the file can no longer be asked for. */
  const own = file && draft?.files[file.path];
  const fileQuery = useArtifactFileQuery(
    artifactId,
    number,
    file?.path ?? '',
    file !== undefined && !isLarge && !own,
  );
  const { data } = fileQuery;
  const fileFailure = useLoadFailure(fileQuery, `${artifactId}:${number}:${file?.path ?? ''}`);
  if (!file) {
    return null;
  }
  /** Mixed line endings could not be given back as they were, so such a file is only shown. */
  const read = data?.text != null && !isLarge ? toEditable(data.text, data.bom) : null;
  const editable = own ? { text: own.original, crlf: own.crlf, bom: own.bom } : read;
  const copied = own?.text ?? data?.text;

  const items: MenuItemProps[] = files.map((one) => ({
    id: `${menuId}-${one.path}`,
    ariaRole: 'menuitemradio' as const,
    ariaChecked: one === file,
    icon: one === file ? <Check /> : <span />,
    label: one.path,
    onClick: () => {
      setJump(null);
      onChoose(one.path);
    },
  }));

  /** The lines of the file with an error, while its text is still the one that did not build. */
  const failure = edit?.failure?.kind === 'build' ? edit.failure : null;
  const marked =
    failure && failure.texts[file.path] === draft?.files[file.path]?.text
      ? linesOf(failure.errors, file.path)
      : undefined;
  const openAt = ({ path: target, line = 1, column }: TArtifactBuildError) => {
    if (target !== undefined) {
      onChoose(target);
      setJump({ path: target, line, column });
    }
  };

  const draw = () => {
    /** The person's own text is shown, whatever has become of the file. */
    if (!own && (isLarge || data?.text === null)) {
      return (
        <Hidden
          key={file.path}
          path={file.path}
          version={number}
          artifactId={artifactId}
          reason={localize(isLarge ? 'com_ui_exhibit_file_large' : 'com_ui_exhibit_file_binary')}
        />
      );
    }
    if (draft && editable && edit) {
      const { text: original, crlf, bom } = editable;
      return (
        <Field
          key={file.path}
          path={file.path}
          text={draft.files[file.path]?.text ?? original}
          readOnly={ended !== undefined}
          marked={marked}
          cursor={jump?.path === file.path ? jump : undefined}
          onLand={landInText}
          onChange={(text) => edit.write(file.path, text, { original, crlf, bom })}
        />
      );
    }
    if (data && data.text !== null) {
      return <Text key={file.path} path={file.path} text={data.text} />;
    }
    if (fileFailure) {
      const retryable = canRetryError(fileFailure.error);
      return (
        <RetryableError
          autoRetry={false}
          onRetry={retryable ? fileFailure.retry : undefined}
          isRetrying={fileFailure.isRetrying}
          title={localize('com_ui_exhibit_file_error')}
          detail={retryable ? localize('com_ui_exhibit_error_info') : undefined}
          labels={{
            retry: localize('com_ui_retry'),
            retrying: localize('com_agents_error_retrying'),
            countdown: () => '',
          }}
        />
      );
    }
    return <Loading label={localize('com_ui_loading')} />;
  };

  return (
    <>
      <div className="border-border-light flex h-10 shrink-0 items-center justify-between gap-2 border-b px-3 text-xs">
        {files.length > 1 ? (
          <DropdownPopup
            portal
            focusLoop
            unmountOnHide
            items={items}
            menuId={menuId}
            isOpen={isOpen}
            setIsOpen={setOpen}
            trigger={
              <Ariakit.MenuButton
                aria-label={localize('com_ui_exhibit_file_choose', { 0: file.path })}
                render={<Button type="button" variant="ghost" size="sm" className="min-w-0" />}
              >
                <span className="truncate" dir="ltr">
                  {file.path}
                </span>
                <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
              </Ariakit.MenuButton>
            }
          />
        ) : (
          <span className="truncate" dir="ltr">
            {file.path}
          </span>
        )}
        <span className="flex shrink-0 items-center gap-1">
          {edit && !edit.draft && editable && newest !== undefined && (
            <Button
              ref={landAtStart}
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => edit.start(number, newest)}
              aria-label={localize('com_ui_exhibit_editor_start', { 0: file.path })}
            >
              <Pencil className="size-4" aria-hidden="true" />
              {localize('com_ui_edit')}
            </Button>
          )}
          {copied && <Copy key={file.path} text={copied} />}
          {copied != null && (
            <Save
              key={`${number}-${file.path}`}
              path={file.path}
              version={number}
              artifactId={artifactId}
              text={own && toStored(own.text, own)}
            />
          )}
        </span>
      </div>
      {draft && edit && (
        <Bar
          edit={edit}
          files={files}
          ended={ended}
          onOpen={openAt}
          artifactId={artifactId}
          isChanging={isChanging}
        />
      )}
      {draw()}
    </>
  );
}
