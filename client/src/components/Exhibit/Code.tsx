import { useEffect, useId, useRef, useState } from 'react';
import copy from 'copy-to-clipboard';
import * as Ariakit from '@ariakit/react';
import { Check, ChevronDown, Download } from 'lucide-react';
import { CopyButton, langFromPath, useLazyHighlight } from '@librechat/chat/components';
import { Button, Spinner, DropdownPopup, RetryableError, useToastContext } from '@librechat/client';
import type { TArtifactVersion } from 'librechat-data-provider';
import type { MenuItemProps } from '~/common/menus';
import { useArtifactFileQuery, useSaveArtifactFileMutation } from '~/data-provider/Exhibits';
import useLocalize from '~/hooks/useLocalize';
import Loading from './Loading';

/**
 * Bytes of a file that is shown, and characters of one that is shown in colors. The text becomes
 * part of LibreChat's own page, so more would slow down the whole chat, whatever an administrator
 * lets people store.
 */
export const SHOWN_SIZE = 1_048_576;
export const COLORED_LENGTH = 131_072;

const COPIED_MS = 3_000;

function Copy({ text }: { text: string }) {
  const localize = useLocalize();
  const [isCopied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <CopyButton
      isCopied={isCopied}
      label={localize('com_ui_copy_code')}
      onClick={() => {
        copy(text, { format: 'text/plain' });
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), COPIED_MS);
      }}
    />
  );
}

/** In place of a text that is not shown: the reason, and the file itself. */
function Hidden({
  reason,
  path,
  version,
  artifactId,
}: {
  reason: string;
  path: string;
  version: number;
  artifactId: string;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { mutate, isLoading } = useSaveArtifactFileMutation(artifactId, version);
  const save = () =>
    mutate(path, {
      onError: () => showToast({ status: 'error', message: localize('com_ui_exhibit_file_error') }),
    });
  return (
    <div className="text-text-secondary flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm">
      <p>{reason}</p>
      <Button
        type="button"
        variant="outline"
        onClick={save}
        disabled={isLoading}
        aria-label={localize('com_ui_exhibit_file_download', { 0: path })}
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

interface CodeProps {
  artifactId: string;
  version: TArtifactVersion;
  /** The file that was chosen. Another version may not have it, and then shows its entry. */
  path: string | null;
  onChoose: (path: string) => void;
}

/** The files of a version as text, one at a time. They are only read here, never run. */
export default function Code({ artifactId, version, path, onChoose }: CodeProps) {
  const localize = useLocalize();
  const menuId = useId();
  const [isOpen, setOpen] = useState(false);
  const { files, entry, number } = version;
  const file =
    files.find((one) => one.path === path) ?? files.find((one) => one.path === entry) ?? files[0];
  const isLarge = (file?.size ?? 0) > SHOWN_SIZE;
  const { data, isError, refetch } = useArtifactFileQuery(
    artifactId,
    number,
    file?.path ?? '',
    file !== undefined && !isLarge,
  );
  if (!file) {
    return null;
  }

  const items: MenuItemProps[] = files.map((one) => ({
    id: `${menuId}-${one.path}`,
    ariaRole: 'menuitemradio' as const,
    ariaChecked: one === file,
    icon: one === file ? <Check /> : <span />,
    label: one.path,
    onClick: () => onChoose(one.path),
  }));

  const draw = () => {
    if (isLarge || data?.text === null) {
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
    if (data) {
      return <Text key={file.path} path={file.path} text={data.text} />;
    }
    if (isError) {
      return (
        <RetryableError
          autoRetry={false}
          onRetry={() => void refetch()}
          title={localize('com_ui_exhibit_file_error')}
          detail={localize('com_ui_exhibit_error_info')}
          labels={{
            retry: localize('com_ui_retry'),
            retrying: localize('com_ui_loading'),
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
        {data?.text && <Copy key={file.path} text={data.text} />}
      </div>
      {draw()}
    </>
  );
}
