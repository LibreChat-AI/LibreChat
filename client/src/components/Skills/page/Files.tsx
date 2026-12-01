import { useMemo, useRef, useState } from 'react';
import { ChevronRight, FileText, Folder, ScrollText, Trash2 } from 'lucide-react';
import {
  Button,
  OGDialog,
  OGDialogTemplate,
  TooltipAnchor,
  useToastContext,
} from '@librechat/client';
import type { TSkillFile } from 'librechat-data-provider';
import type { CSSProperties } from 'react';
import type { TreeEntry } from '~/components/Skills/utils/tree';
import {
  useListSkillFilesQuery,
  useUploadSkillFileMutation,
  useDeleteSkillFileMutation,
} from '~/data-provider';
import { AddButton, Rows, Section } from '~/components/Workspace/Page/Section';
import { buildFileTree } from '~/components/Skills/utils/tree';
import { Collapse, ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const INSTRUCTIONS = 'SKILL.md';

/** One row of the file list: a 40px row with a 28px chip, the same anatomy as a tool row.
 *  The name opens it; what else can be done to it shows on hover and on focus. */
function Row({
  depth,
  icon: Icon,
  name,
  title,
  current,
  expanded,
  onOpen,
  onRemove,
  removeLabel,
}: {
  depth: number;
  icon: typeof FileText;
  name: string;
  title?: string;
  current?: boolean;
  expanded?: boolean;
  onOpen: () => void;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  const localize = useLocalize();
  return (
    <div
      role="listitem"
      style={{ '--indent': `${depth}rem` } as CSSProperties}
      className={cn(
        'group hover:bg-surface-secondary relative ms-(--indent) flex items-center gap-2 rounded-lg py-1.5 pe-2',
        current && 'bg-surface-secondary',
      )}
    >
      <Button
        type="button"
        variant="row-content"
        className="min-w-0 flex-1"
        title={title}
        aria-current={current ? 'true' : undefined}
        aria-expanded={expanded}
        onClick={onOpen}
      >
        <span className="bg-surface-tertiary text-text-secondary flex size-7 shrink-0 items-center justify-center rounded-md">
          <Icon className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        </span>
        <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
          {name}
        </span>
        {expanded != null && (
          <ChevronRight
            className={cn(
              'text-text-tertiary size-3.5 shrink-0 rtl:rotate-180',
              expanded && 'rotate-90 rtl:-rotate-90',
            )}
            aria-hidden="true"
          />
        )}
      </Button>
      {onRemove != null && (
        <div className="no-touch:opacity-0 flex shrink-0 items-center group-focus-within:opacity-100 group-hover:opacity-100">
          <TooltipAnchor
            description={localize('com_ui_delete')}
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={removeLabel}
                onClick={onRemove}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            }
          />
        </div>
      )}
    </div>
  );
}

/** The skill's files: SKILL.md first, which is the instructions, then what it bundles.
 *  Opening one shows it where the instructions are; the name in the list is the way back. */
export default function Files({
  skillId,
  active,
  editable,
  onOpen,
}: {
  skillId: string;
  /** The open file, or null while the instructions are showing. */
  active: string | null;
  /** Whether files can be added and removed. */
  editable: boolean;
  /** Opens a file, or the instructions for null. */
  onOpen: (path: string | null) => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const input = useRef<HTMLInputElement>(null);
  const [folders, setFolders] = useState<ReadonlySet<string>>(new Set());
  const [removing, setRemoving] = useState<string | null>(null);
  const filesQuery = useListSkillFilesQuery(skillId);
  const files: TSkillFile[] = useMemo(() => filesQuery.data?.files ?? [], [filesQuery.data]);
  const tree = useMemo(() => buildFileTree(files), [files]);

  const upload = useUploadSkillFileMutation();
  const remove = useDeleteSkillFileMutation({
    onSuccess: (_response, variables) => {
      showToast({ status: 'success', message: localize('com_ui_skill_file_deleted') });
      if (active === variables.relativePath) {
        onOpen(null);
      }
    },
    onError: () => {
      showToast({ status: 'error', message: localize('com_ui_skill_file_delete_error') });
    },
  });

  const add = async (list: FileList | null) => {
    const picked = Array.from(list ?? []);
    for (const file of picked) {
      const formData = new FormData();
      formData.append('relativePath', file.name);
      formData.append('file', file);
      try {
        await upload.mutateAsync({ skillId, formData });
        showToast({
          status: 'success',
          message: localize('com_ui_skill_file_uploaded', { 0: file.name }),
        });
      } catch {
        showToast({
          status: 'error',
          message: localize('com_ui_skill_file_upload_error', { 0: file.name }),
        });
      }
    }
    if (input.current) {
      input.current.value = '';
    }
  };

  const toggle = (path: string) =>
    setFolders((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) {
        next.add(path);
      }
      return next;
    });

  const rows = (entries: TreeEntry[], depth: number) =>
    entries.map((entry) => {
      if (entry.type === 'folder') {
        const open = folders.has(entry.path);
        return (
          <div key={entry.path} role="presentation" className="flex flex-col">
            <Row
              depth={depth}
              icon={Folder}
              name={entry.name}
              title={entry.path}
              expanded={open}
              onOpen={() => toggle(entry.path)}
            />
            {/* Opens and closes with the shared height reveal; the closed contents are inert. */}
            <Collapse open={open}>{rows(entry.children ?? [], depth + 1)}</Collapse>
          </div>
        );
      }
      const instructions = entry.path === INSTRUCTIONS;
      return (
        <Row
          key={entry.path}
          depth={depth}
          icon={instructions ? ScrollText : FileText}
          name={entry.name}
          title={entry.path}
          current={instructions ? active == null : active === entry.path}
          onOpen={() => onOpen(instructions ? null : entry.path)}
          onRemove={editable && !instructions ? () => setRemoving(entry.path) : undefined}
          removeLabel={localize('com_ui_skill_file_delete', { 0: entry.name })}
        />
      );
    });

  return (
    <Section
      title={localize('com_ui_skill_files')}
      action={
        editable ? (
          <>
            <AddButton
              label={localize('com_ui_skill_upload_file')}
              disabled={upload.isLoading}
              onClick={() => input.current?.click()}
            />
            <input
              ref={input}
              type="file"
              multiple
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => void add(event.target.files)}
            />
          </>
        ) : undefined
      }
    >
      <Rows>
        <div role="list" aria-label={localize('com_ui_skill_files')} className="flex flex-col py-1">
          {rows(tree, 0)}
        </div>
      </Rows>
      {/* The list never loaded: the tree alone would read as a skill with no files. */}
      {filesQuery.isError && files.length === 0 && (
        <ErrorCard
          message={localize('com_ui_skill_files_load_error')}
          action={{
            label: localize('com_ui_retry'),
            onClick: () => void filesQuery.refetch(),
          }}
        />
      )}
      <OGDialog open={removing != null} onOpenChange={(open) => !open && setRemoving(null)}>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_delete')}
          className="max-w-[28.125rem]"
          main={
            <p className="text-text-primary text-start text-sm">
              {localize('com_ui_skill_file_delete_confirm', { 0: removing ?? '' })}
            </p>
          }
          selection={{
            selectHandler: () => {
              if (removing != null) {
                remove.mutate({ skillId, relativePath: removing });
              }
              setRemoving(null);
            },
            selectClasses:
              'bg-surface-destructive hover:bg-surface-destructive-hover transition-colors duration-200 text-text-on-status',
            selectText: localize('com_ui_delete'),
          }}
        />
      </OGDialog>
    </Section>
  );
}
