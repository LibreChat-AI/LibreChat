import { logger } from '@librechat/data-schemas';
import {
  Tools,
  Constants,
  EModelEndpoint,
  EToolResources,
  isAgentsEndpoint,
  AgentCapabilities,
  resolveSpecUserToggle,
  hasToolResourceDestination,
} from 'librechat-data-provider';
import type { AppConfig, FileMethods } from '@librechat/data-schemas';
import type { Agent, TModelSpec } from 'librechat-data-provider';
import type { createRagContextHandlers } from '~/files/rag/context';
import type { ToolRoleGrants } from '~/tools/rolePermissions';
import type { TurnCaller, TurnScope } from '../scope';
import type { ThreadMessage } from '~/utils/message';
import { readBranchFiles, readChatTurnState, updateChatTurnState } from './state';
import { getOwnerHistoricalFiles } from '~/files/owner';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getThreadData } from '~/utils/message';
import { isEnabled } from '~/utils/common';
import { isRagEnabled } from '~/files/rag';

type RagHandlers = Omit<NonNullable<ReturnType<typeof createRagContextHandlers>>, 'retrieve'>;
type SearchFile = Parameters<RagHandlers['processFile']>[0];

export type FileSearchDb = Pick<FileMethods, 'getFiles'> & {
  getMessages: (
    filter: { conversationId: string; user: string },
    select: string,
  ) => Promise<ThreadMessage[]>;
};

/** The deployment's RAG settings, as its environment holds them. */
export interface RagSettings {
  url?: string;
  /** Gives direct chats the whole text of their files instead of the tool. */
  fullContext?: string;
}

interface FileSearchTurn {
  scope: TurnScope;
  rag: RagSettings;
  endpoint?: string | null;
  /** The File Search switch, as the person left it. */
  toggle?: boolean;
  modelSpec: TModelSpec | null;
  /** A second model answers too, and its own spec may say nothing about File Search. */
  compares: boolean;
  /** What the person's role may use, read once per request. */
  resolveGrants: () => Promise<Pick<ToolRoleGrants, 'fileSearch'>>;
}

interface FileSources {
  conversationId?: string | null;
  parentMessageId?: string | null;
  requestFiles: readonly { file_id?: string }[];
  conversation: Promise<{ excludedFiles?: string[] } | null | undefined>;
  project: Promise<{ files: readonly object[] } | null | undefined>;
}

interface FileSearch {
  /** Whether the turn's branch or project has files to search. Reads only if that decides. */
  find: (sources: FileSources, db: FileSearchDb) => Promise<boolean>;
  settle: (agent: Agent, found: boolean, available: boolean) => void;
}

/**
 * Whether the deployment gives a direct chat with files the tool while nobody has chosen. The
 * startup config carries it too, so the switch shows what the turn does. It says nothing about the
 * person's role, which whoever asks has to check as well.
 */
export function isFileSearchOffered(
  config: Pick<AppConfig, 'config' | 'endpoints'>,
  rag: RagSettings,
): boolean {
  const capabilities = config.endpoints?.[EModelEndpoint.agents]?.capabilities;
  return (
    isRagEnabled(rag.url) &&
    !isEnabled(rag.fullContext) &&
    /** Answers checked as plain text are withheld once they hold a tool call. */
    config.config?.outputProtection == null &&
    capabilities?.includes(AgentCapabilities.file_search) === true
  );
}

/**
 * Decides how a chat without a saved agent searches its files. On: the tool. Off, chosen by the
 * person or the model spec: nothing. Not chosen: the tool, if there is something to search. It
 * always takes the File Search capability and permission.
 */
export function createFileSearch({
  rag,
  scope,
  toggle,
  endpoint,
  compares,
  modelSpec,
  resolveGrants,
}: FileSearchTurn): FileSearch {
  const choice = resolveSpecUserToggle(toggle, modelSpec, 'file_search') ?? modelSpec?.fileSearch;
  const direct = !isAgentsEndpoint(endpoint);
  const fullContext = isEnabled(rag.fullContext);
  const reads =
    direct && (choice === undefined || compares) && isFileSearchOffered(scope.config, rag);

  return {
    async find({ project, conversation, requestFiles, conversationId, parentMessageId }, db) {
      /** The role first: nothing is read for somebody who may not search. */
      if (!reads || !(await resolveGrants()).fileSearch) return false;
      const { user } = scope;
      const readBranch = async () => {
        if (!conversationId || !parentMessageId || parentMessageId === Constants.NO_PARENT) return;
        const known = readBranchFiles(scope, conversationId, parentMessageId);
        if (known) return known;
        const messages = await db.getMessages(
          { conversationId, user: user.id },
          'messageId parentMessageId files attachments',
        );
        const { fileIds } = getThreadData(messages, parentMessageId);
        const branchFiles = { conversationId, parentMessageId, ids: fileIds };
        updateChatTurnState(scope, { branchFiles });
        return branchFiles;
      };
      const [holder, stored, branchFiles] = await Promise.all([
        project,
        conversation,
        readBranch(),
      ]);
      if (holder?.files.length) return true;
      const ids = new Set(branchFiles?.ids);
      for (const { file_id } of requestFiles) {
        if (file_id) ids.add(file_id);
      }
      for (const id of stored?.excludedFiles ?? []) ids.delete(id);
      const records = await getOwnerHistoricalFiles([...ids], user, (filter) =>
        db.getFiles(filter, {}, { text: 0 }),
      );
      if (branchFiles) updateChatTurnState(scope, { branchFiles: { ...branchFiles, records } });
      return records.some((file) => hasToolResourceDestination(file, EToolResources.file_search));
    },
    settle(agent, found, available) {
      if (!direct) return;
      updateChatTurnState(scope, {
        fileSearch: {
          offered: found && available,
          fullContext: fullContext && available && choice !== false,
        },
      });
      agent.tools = withOfferedSearch(scope, agent.tools ?? [], choice);
    },
  };
}

/** The tools of one model of the turn, with File Search if nobody chose and there are files. */
export function withOfferedSearch(req: object, tools: string[], choice?: boolean): string[] {
  const offered = choice === undefined && readChatTurnState(req).fileSearch?.offered === true;
  return offered ? [...tools, Tools.file_search] : tools;
}

/** Whether the turn's prompt gets the text of its files (`RAG_USE_FULL_CONTEXT`). */
export function usesFullContext(req: object | null | undefined): boolean {
  return readChatTurnState(req).fileSearch?.fullContext === true;
}

/** What the text found in a turn's files is read from again, once the turn goes on after a pause. */
export interface ResumeSearch {
  /** The turn's options, resolved again for this run. */
  turn: { resendFiles?: boolean; excludedFiles?: readonly string[] };
  /** The files the turn sends, read again for the person: one they lost access to is not here. */
  files: readonly SearchFile[];
  /** Those of earlier messages, sent again unless the turn leaves them out. */
  earlier: readonly SearchFile[];
  messages: readonly { messageId?: string; text?: string | null }[];
  /** The user message the paused turn answers. */
  messageId?: string | null;
  createHandlers: (req: TurnCaller, query: string) => RagHandlers | undefined;
}

/**
 * The text of the turn's files, for a turn that has it in its prompt (`usesFullContext`). A pause
 * does not store it, so it is read again. A failed read leaves it out, so an approved run still
 * goes on.
 */
export async function readResumeSearch(
  req: TurnCaller,
  { turn, files, earlier, messages, messageId, createHandlers }: ResumeSearch,
  conversationId?: string,
): Promise<string | undefined> {
  if (!usesFullContext(req)) return undefined;
  const excluded = new Set(turn.excludedFiles);
  const resent =
    turn.resendFiles === false ? [] : earlier.filter((file) => !excluded.has(file.file_id));
  const embedded = [...resent, ...files].filter((file) => file.embedded === true);
  if (embedded.length === 0) return undefined;
  try {
    const query = messages.find((message) => message.messageId === messageId)?.text ?? '';
    const handlers = createHandlers(req, query);
    if (handlers == null) return undefined;
    embedded.forEach((file) => void handlers.processFile(file));
    return (await handlers.createContext()) || undefined;
  } catch (error) {
    logger.error('[resume] The run goes on without the text of its files: the search failed', {
      conversationId,
      files: new Set(embedded.map((file) => file.file_id)).size,
      ...getSafeErrorMetadata(error),
    });
    return undefined;
  }
}
