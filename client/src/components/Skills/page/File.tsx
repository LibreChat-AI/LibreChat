import { useId, useMemo, useRef, useState } from 'react';
import { Check, Copy } from 'lucide';
import { ChevronLeft, FileQuestion, Pencil } from 'lucide-react';
import { apiBaseUrl, encodePathSegment } from 'librechat-data-provider';
import {
  Radio,
  Button,
  Spinner,
  MorphIcon,
  TooltipAnchor,
  useToastContext,
} from '@librechat/client';
import type { TSkillFileContentResponse } from 'librechat-data-provider';
import SkillTextEditor from '~/components/Skills/display/SkillTextEditor';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import { useGetSkillFileContentQuery } from '~/data-provider';
import LoadError from '~/components/ui/LoadError';
import { useLocalize } from '~/hooks';
import Preview from './Preview';
import { cn } from '~/utils';

type View = 'rendered' | 'source';

/** `useGetSkillFileContentQuery` maps terminal 403/404/410 responses to `data: null`. */
const UNAVAILABLE_ERROR = { status: 404 };
type Editing = TSkillFileContentResponse & { content: string };

const NO_KEYS = new Set<string>();

/** A file of the skill, opened where the instructions are. The row above it names the file
 *  and holds what can be done with it, level with the instructions' own row. */
export default function File({
  skillId,
  path,
  canEdit,
  onBack,
}: {
  skillId: string;
  path: string;
  /** Whether the file can be replaced: its author can edit and the server can do a
   *  conditional write. */
  canEdit: boolean;
  onBack: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const query = useGetSkillFileContentQuery(skillId, path);
  const { data, isLoading } = query;
  const scope = `${skillId}:${path}`;
  const unavailable = !isLoading && !query.isError && data === null;
  const normalized = {
    ...query,
    data: data ?? undefined,
    isError: query.isError || (!isLoading && data == null),
    error: unavailable ? UNAVAILABLE_ERROR : query.error,
  };
  const loadError = useLoadFailure(normalized, scope);
  const staleError = useStaleFailure(normalized, scope);
  const viewId = useId();
  const [view, setView] = useState<View>('rendered');
  const [editing, setEditing] = useState<Editing | null>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isMarkdown = path.endsWith('.md');
  const isImage = data?.mimeType?.startsWith('image/') ?? false;
  const isText = data != null && !data.isBinary && data.content != null;
  const editable = canEdit && isText && !!data?.fileId && editing == null;
  const rawUrl = useMemo(
    () =>
      `${apiBaseUrl()}/api/skills/${encodePathSegment(skillId)}/files/${encodePathSegment(path)}?raw=true`,
    [skillId, path],
  );
  const options = useMemo(
    () => [
      { value: 'rendered', label: localize('com_ui_skill_view_rendered') },
      { value: 'source', label: localize('com_ui_skill_view_source') },
    ],
    [localize],
  );

  const copy = async () => {
    if (copied || !data?.content) {
      return;
    }
    try {
      await navigator.clipboard.writeText(data.content);
      setCopied(true);
      showToast({ message: localize('com_ui_copied_to_clipboard'), status: 'success' });
      if (timer.current) {
        clearTimeout(timer.current);
      }
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      showToast({ message: localize('com_ui_copy_failed'), status: 'error' });
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1">
      {/* On a phone the name keeps its room beside the buttons and the view goes below. */}
      <div className="flex min-h-9 items-center justify-between gap-3 max-md:flex-wrap max-md:gap-1">
        <div className="flex min-w-0 items-center gap-1 max-md:grow max-md:basis-32">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="-ms-2.5 shrink-0"
            aria-label={localize('com_ui_skill_back_to_instructions')}
            onClick={onBack}
          >
            <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
            <span className="max-sm:sr-only">{localize('com_ui_skill_instructions')}</span>
          </Button>
          <span className="text-text-secondary" aria-hidden="true">
            /
          </span>
          <h3 className="text-text-primary min-w-0 truncate text-sm font-medium" title={path}>
            {data?.filename ?? path}
          </h3>
        </div>
        <div className="flex shrink-0 items-center gap-1 max-md:contents">
          {isMarkdown && isText && editing == null && (
            <div className="flex max-md:order-last max-md:w-full">
              <span id={viewId} className="sr-only">
                {localize('com_ui_skill_view_mode')}
              </span>
              <Radio
                options={options}
                value={view}
                onChange={(value) => setView(value === 'source' ? 'source' : 'rendered')}
                size="sm"
                aria-labelledby={viewId}
              />
            </div>
          )}
          {isText && editing == null && (
            <TooltipAnchor
              description={copied ? localize('com_ui_copied') : localize('com_ui_copy')}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={localize('com_ui_copy_to_clipboard')}
                  onClick={copy}
                >
                  <MorphIcon icon={copied ? Check : Copy} className="size-4" />
                </Button>
              }
            />
          )}
          {editable && data?.content != null && (
            <TooltipAnchor
              description={localize('com_ui_edit')}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={localize('com_ui_edit')}
                  onClick={() => setEditing({ ...data, content: data.content as string })}
                >
                  <Pencil className="size-4" aria-hidden="true" />
                </Button>
              }
            />
          )}
        </div>
      </div>
      <div
        className={cn(
          'flex min-h-40 min-w-0 flex-1 flex-col overflow-y-auto',
          editing == null && 'border-border-control rounded-lg border px-3 py-2',
        )}
      >
        {editing != null && (
          <SkillTextEditor
            skillId={skillId}
            relativePath={path}
            file={editing}
            canEdit={canEdit}
            onClose={() => setEditing(null)}
          />
        )}
        {editing == null && isLoading && loadError == null && (
          <div className="flex items-center justify-center py-12">
            <Spinner tone="secondary" className="size-6" aria-label={localize('com_ui_loading')} />
          </div>
        )}
        {editing == null && loadError != null && (
          <LoadError title={localize('com_ui_skill_file_load_error')} failure={loadError} />
        )}
        {editing == null && staleError != null && (
          <LoadError
            beside
            className="mb-2"
            title={localize('com_ui_skill_file_load_error')}
            failure={staleError}
          />
        )}
        {editing == null && data != null && !isLoading && loadError == null && (
          <>
            {data.isBinary && isImage && (
              <img
                src={rawUrl}
                alt={data.filename}
                className="max-h-[37.5rem] max-w-full rounded-lg object-contain"
              />
            )}
            {((data.isBinary && !isImage) || (!data.isBinary && data.content == null)) && (
              <div className="text-text-secondary flex flex-col items-center justify-center gap-2 py-12">
                <FileQuestion className="size-8" aria-hidden="true" />
                {data.isBinary && <p className="text-sm">{localize('com_ui_skill_file_binary')}</p>}
                <Button asChild variant="outline" size="sm">
                  <a href={rawUrl} download={data.filename}>
                    {localize('com_ui_skill_file_download')}
                  </a>
                </Button>
              </div>
            )}
            {isText && isMarkdown && view === 'rendered' && (
              <Preview
                content={data.content as string}
                skillId={skillId}
                path={path}
                skipKeys={NO_KEYS}
              />
            )}
            {isText && (!isMarkdown || view === 'source') && (
              <pre className="text-text-primary font-mono text-sm leading-relaxed break-words whitespace-pre-wrap">
                {data.content}
              </pre>
            )}
          </>
        )}
      </div>
    </div>
  );
}
