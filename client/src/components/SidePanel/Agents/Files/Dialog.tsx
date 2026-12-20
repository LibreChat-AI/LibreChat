import { useCallback, useEffect, useRef, useState } from 'react';
import { Paperclip } from 'lucide-react';
import { useFormContext } from 'react-hook-form';
import { AgentCapabilities, EToolResources } from 'librechat-data-provider';
import {
  Button,
  OGDialog,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
} from '@librechat/client';
import type { AgentForm, ExtendedFile } from '~/common';
import { useDeleteFile } from '~/Providers/FilesHostContext';
import { useLazyEffect, useLocalize } from '~/hooks';
import { Tile } from '../Builder/Row';
import Section from './Section';

type Entries = [string, ExtendedFile][];

/** Stable, so an absent resource does not resync its files on every render. */
const NONE: Entries = [];

/** The agent's files for one resource, kept in step with what the agent query returns. */
function useFiles(entries: Entries, open: boolean) {
  const [files, setFiles] = useState(() => new Map(entries));
  useLazyEffect(() => setFiles(new Map(entries)), [entries], 750);
  const latest = useRef(entries);
  latest.current = entries;
  /** The dialog stays mounted, so each opening starts again from the agent's files: one a
   *  failed deletion took off the list comes back instead of staying hidden. */
  useEffect(() => {
    if (open) {
      setFiles(new Map(latest.current));
    }
  }, [open]);
  return [files, setFiles] as const;
}

type Props = {
  open: boolean;
  agentId: string;
  /** Present when the deployment offers the resource. */
  search?: Entries;
  context?: Entries;
  onClose: () => void;
  /** Takes File Search off the agent, offered while it holds no files. */
  onRemove?: () => void;
};

/** Both file resources in one dialog: rows are marked, and the footer removes what is marked. */
export default function FilesDialog({ open, agentId, search, context, onClose, onRemove }: Props) {
  const localize = useLocalize();
  const contentRef = useRef<HTMLDivElement>(null);
  const { setValue } = useFormContext<AgentForm>();
  const [searchFiles, setSearchFiles] = useFiles(search ?? NONE, open);
  const [contextFiles, setContextFiles] = useFiles(context ?? NONE, open);
  const [marked, setMarked] = useState<Record<string, Set<string>>>({});
  const deleteSearch = useDeleteFile({
    agent_id: agentId,
    tool_resource: EToolResources.file_search,
  });
  const deleteContext = useDeleteFile({ agent_id: agentId, tool_resource: EToolResources.context });

  const markedIn = (resource: EToolResources) => marked[resource] ?? new Set<string>();
  const select = useCallback(
    (resource: EToolResources) => (fileId: string, on: boolean) =>
      setMarked((current) => {
        const next = new Set(current[resource]);
        if (on) {
          next.add(fileId);
        } else {
          next.delete(fileId);
        }
        return { ...current, [resource]: next };
      }),
    [],
  );

  /** Only files still listed count, so one deleted elsewhere drops out of the total. */
  const count =
    [...markedIn(EToolResources.file_search)].filter((id) => searchFiles.has(id)).length +
    [...markedIn(EToolResources.context)].filter((id) => contextFiles.has(id)).length;

  const remove = () => {
    for (const id of markedIn(EToolResources.file_search)) {
      const file = searchFiles.get(id);
      if (file) {
        deleteSearch({ file, setFiles: setSearchFiles });
      }
    }
    for (const id of markedIn(EToolResources.context)) {
      const file = contextFiles.get(id);
      if (file) {
        deleteContext({ file, setFiles: setContextFiles });
      }
    }
    setMarked({});
  };

  const close = () => {
    setMarked({});
    onClose();
  };

  return (
    <OGDialog open={open} onOpenChange={(next) => !next && close()}>
      <OGDialogContent
        ref={contentRef}
        tabIndex={-1}
        focusOutline="hidden"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus();
        }}
        className="w-11/12 max-w-[35rem] gap-0 overflow-hidden p-0 md:max-h-[85dvh]"
        aria-describedby={undefined}
        data-testid="files-dialog"
      >
        <div className="flex max-h-[85dvh] min-w-0 flex-col">
          <OGDialogHeader className="flex flex-row items-center gap-3 space-y-0 px-6 pe-14 pt-6 pb-4 text-start">
            <Tile>
              <Paperclip className="size-4" strokeWidth={1.75} />
            </Tile>
            <OGDialogTitle className="min-w-0 truncate text-lg font-semibold">
              {localize('com_agents_section_files')}
            </OGDialogTitle>
          </OGDialogHeader>
          <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-6 pt-1 pb-6">
            {search != null && (
              <Section
                agentId={agentId}
                resource={EToolResources.file_search}
                title={localize('com_ui_tool_name_file_search')}
                info={localize('com_agents_file_search_info')}
                uploadLabel={localize('com_ui_upload_file_search')}
                files={searchFiles}
                setFiles={setSearchFiles}
                selected={markedIn(EToolResources.file_search)}
                onSelect={select(EToolResources.file_search)}
                onUpload={() =>
                  setValue(AgentCapabilities.file_search, true, { shouldDirty: true })
                }
              />
            )}
            {context != null && (
              <Section
                agentId={agentId}
                resource={EToolResources.context}
                title={localize('com_agents_file_context_label')}
                info={localize('com_agents_file_context_description')}
                uploadLabel={localize('com_ui_upload_file_context')}
                files={contextFiles}
                setFiles={setContextFiles}
                selected={markedIn(EToolResources.context)}
                onSelect={select(EToolResources.context)}
              />
            )}
          </div>
          <div className="flex items-center gap-2 px-6 pb-6">
            {count > 0 && (
              <Button type="button" variant="outline" onClick={remove}>
                {localize('com_agents_files_remove', { count })}
              </Button>
            )}
            {count === 0 && onRemove != null && (
              <Button type="button" variant="outline" onClick={onRemove}>
                {localize('com_ui_tools_remove')}
              </Button>
            )}
            <Button type="button" className="ms-auto" onClick={close}>
              {localize('com_ui_done')}
            </Button>
          </div>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
