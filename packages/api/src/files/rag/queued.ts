import { EToolResources, Tools } from 'librechat-data-provider';
import type { AgentToolResources, TFile, TurnFileConsumers } from 'librechat-data-provider';
import type { ProvisionState } from '~/agents/resources';

export const EMPTY_FILE_SEARCH_CONTEXT: string = `- Note: Semantic search is available through the ${Tools.file_search} tool but no files are currently loaded. Request the user to upload documents to search through.`;

export const FILE_SEARCH_CONTEXT_HEADER: string = `- Note: Use the ${Tools.file_search} tool to find relevant information within:`;

export interface FileSearchAgent {
  fileConsumers?: TurnFileConsumers;
  tool_resources?: AgentToolResources;
  provisionState?: ProvisionState;
  dynamicToolContextMap?: Record<string, unknown>;
}

/** Single bullet line matching `primeFiles` so queued and embedded turns stay byte-identical. */
export function formatFileSearchEntry(
  file: Pick<TFile, 'file_id' | 'filename'>,
  agentFileIds: ReadonlySet<string>,
): string {
  const name = file.filename || file.file_id;
  return `\n\t- ${name}${agentFileIds.has(file.file_id) ? '' : ' (just attached by user)'}`;
}

/** Formats the `file_search` runtime note for primed or queued searchable files. */
export function formatFileSearchContext(
  files: ReadonlyArray<Pick<TFile, 'file_id' | 'filename'> | null | undefined>,
  agentFileIds: ReadonlySet<string>,
): string {
  let toolContext = '';
  for (const file of files) {
    if (!file) {
      continue;
    }
    if (!toolContext) {
      toolContext = FILE_SEARCH_CONTEXT_HEADER;
    }
    toolContext += formatFileSearchEntry(file, agentFileIds);
  }
  return toolContext || EMPTY_FILE_SEARCH_CONTEXT;
}

/**
 * Surfaces files queued for lazy vector-store provisioning in `dynamicToolContextMap.file_search`
 * so the model sees unembedded turn attachments and deferred files before calling `file_search`,
 * rather than the empty-state prompt telling it to ask the user to upload documents.
 */
export function prepareQueuedFileSearchContext(agent: FileSearchAgent): string | undefined {
  if (agent.fileConsumers?.fileSearch !== true) {
    return undefined;
  }
  const queued = agent.provisionState?.vectorDBFiles;
  if (!queued?.length) {
    return undefined;
  }

  const resource = agent.tool_resources?.[EToolResources.file_search];
  const seen = new Set<string>(resource?.file_ids ?? []);
  for (const file of resource?.files ?? []) {
    if (file?.file_id) {
      seen.add(file.file_id);
    }
  }

  const pending: TFile[] = [];
  for (const file of queued) {
    if (!file?.file_id || seen.has(file.file_id)) {
      continue;
    }
    seen.add(file.file_id);
    pending.push(file);
  }
  if (pending.length === 0) {
    return undefined;
  }

  const agentScopedIds = agent.provisionState?.agentScopedFileIds ?? new Set<string>();
  agent.dynamicToolContextMap ??= {};
  const existing = agent.dynamicToolContextMap[Tools.file_search];
  let next: string;
  if (typeof existing !== 'string' || existing === '' || existing === EMPTY_FILE_SEARCH_CONTEXT) {
    next = formatFileSearchContext(pending, agentScopedIds);
  } else if (existing.startsWith(FILE_SEARCH_CONTEXT_HEADER)) {
    next = existing + pending.map((file) => formatFileSearchEntry(file, agentScopedIds)).join('');
  } else {
    next = `${existing}\n${formatFileSearchContext(pending, agentScopedIds)}`;
  }

  agent.dynamicToolContextMap[Tools.file_search] = next;
  return next;
}
