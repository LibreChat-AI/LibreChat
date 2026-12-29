import { useCallback, useEffect, useMemo } from 'react';
import { selectAtom } from 'jotai/utils';
import { useQuery } from '@tanstack/react-query';
import { atom, useAtomValue, useStore } from 'jotai';
import {
  Constants,
  QueryKeys,
  ContentTypes,
  hasToolCallPreview,
  getToolCallPreviewRevision,
} from 'librechat-data-provider';
import {
  getPartKeyIndex,
  isError,
  isNotRun,
  mapAttachments,
  mergeAttachments,
  attachmentScopes,
  acceptedAttachments,
  toolCallStepOwners,
  partitionWorkspaceChanges,
  parseSubagentBackgroundHandle,
} from '@librechat/chat';
import {
  readSubagentArgs,
  getToolCallIntent,
  subagentProgressKey,
  routeNestedAttachments,
  useStoredSubagentHints,
  useStreamedAttachments,
  useLiveSubagentToolCalls,
  resolveSubagentAgentId,
  retainSubagentProgress,
  subagentProgressByToolCallId,
} from '@librechat/chat/react';
import type {
  FullToolCall,
  PartMetadata,
  StoredContentPart,
  TMessage,
} from 'librechat-data-provider';
import type { ActiveSubagentPanel } from '@librechat/chat/react';
import type { TaskRow } from '../BackgroundTasks/rows';
import { useSubagentAttachmentCallsQueries } from '~/data-provider';

const noIdentity = atom(null);

export function useForegroundIdentity(row: TaskRow) {
  const store = useStore();
  const key =
    row.foreground != null && row.messageId != null && row.toolCallId != null
      ? subagentProgressKey(row.messageId, row.toolCallId, row.foreground.partIndex)
      : undefined;
  useEffect(() => (key == null ? undefined : retainSubagentProgress(store, key)), [store, key]);
  const identity = useMemo(
    () =>
      key == null
        ? noIdentity
        : selectAtom(
            subagentProgressByToolCallId(key),
            (progress) =>
              progress == null
                ? null
                : {
                    subagentType: progress.subagentType,
                    subagentKind: progress.subagentKind,
                    agentId: resolveSubagentAgentId(progress, undefined),
                  },
            (a, b) =>
              a?.subagentType === b?.subagentType &&
              a?.subagentKind === b?.subagentKind &&
              a?.agentId === b?.agentId,
          ),
    [key],
  );
  return useAtomValue(identity);
}

type ForegroundCall = {
  part: Extract<StoredContentPart, { type: ContentTypes.TOOL_CALL }>;
  tool: FullToolCall & PartMetadata & { id: string };
  args: ReturnType<typeof readSubagentArgs>;
};

const calls = new WeakMap<StoredContentPart, ForegroundCall | null>();

function foregroundCall(part: StoredContentPart | undefined): ForegroundCall | null {
  if (part?.type !== ContentTypes.TOOL_CALL) return null;
  if (calls.has(part)) return calls.get(part) ?? null;
  const tool = part.tool_call;
  if (tool == null || !('name' in tool) || tool.name !== Constants.SUBAGENT || !tool.id)
    return null;
  const args = readSubagentArgs(tool.args);
  const call =
    tool.backgrounded === true ||
    tool.subagentBackgroundRequested === true ||
    args.runInBackground === true ||
    (tool.argsTruncated === true &&
      (tool as FullToolCall).subagent_content == null &&
      tool.subagentContentOmitted !== true &&
      parseSubagentBackgroundHandle(tool.output, { run_in_background: true }) != null)
      ? null
      : { part, tool: { ...tool, id: tool.id }, args };
  calls.set(part, call);
  return call;
}

function timestamp(value?: string): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function rowsForMessage(message: TMessage, submitting: boolean): TaskRow[] {
  const rows: TaskRow[] = [];
  message.content?.forEach((part, position) => {
    const call = foregroundCall(part);
    if (call == null) return;
    const { tool, args } = call;
    let status: TaskRow['status'];
    if (tool.runStepStatus === 'cancelled' || isNotRun(tool)) {
      status = 'cancelled';
    } else if (tool.runStepStatus === 'failed' || (tool.output != null && isError(tool.output))) {
      status = 'error';
    } else if (tool.runStepStatus === 'completed' || (tool.progress ?? 0) >= 1) {
      status = 'completed';
    } else if (submitting) {
      // While arguments stream, the call can still turn out to request a detached child.
      if (!args.complete && tool.toolDispatchedAt == null) return;
      status = 'running';
    } else {
      status = 'cancelled';
    }
    const partIndex = getPartKeyIndex(part, position);
    const settledAt =
      status === 'running'
        ? undefined
        : (tool.runStepClosedAt ?? timestamp(message.updatedAt) ?? timestamp(message.createdAt));
    const startedAt =
      tool.toolDispatchedAt ??
      (tool.runStepClosedAt != null && tool.runStepDurationMs != null
        ? tool.runStepClosedAt - tool.runStepDurationMs
        : undefined);
    rows.push({
      id: 'foreground:' + subagentProgressKey(message.messageId, tool.id, partIndex),
      kind: 'subagent',
      name: getToolCallIntent(tool.args) ?? '',
      messageId: message.messageId,
      toolCallId: tool.id,
      foreground: { partIndex, position, stepId: tool.stepId },
      subagentType: args.subagentType,
      subagentKind: tool.subagentIdentity?.subagentKind,
      agentId:
        resolveSubagentAgentId(null, tool.subagentIdentity) ??
        (args.subagentType === 'self' && tool.subagentIdentity?.subagentKind !== 'graph'
          ? (part.agentId ?? message.model ?? undefined)
          : undefined),
      status,
      startedAt,
      settledAt,
    });
  });
  return rows;
}

const cachedHistory = new WeakMap<TMessage, TaskRow[]>();
const noRows: TaskRow[] = [];

/** Read the visible branch from the existing message cache. Only its tail can be submitting.
 * Older message objects and unchanged call parts are shared across streaming snapshots. */
export function useForegroundRows(
  conversationId: string,
  tailId: string | undefined,
  isSubmitting: boolean,
  open: boolean,
): TaskRow[] {
  const select = useCallback(
    (messages: TMessage[]) => {
      if (tailId == null) return noRows;
      if (!open) {
        if (!isSubmitting) return noRows;
        for (let index = messages.length - 1; index >= 0; index--) {
          const message = messages[index];
          if (message.messageId === tailId && message.conversationId === conversationId) {
            return message.isCreatedByUser
              ? noRows
              : rowsForMessage(message, true).filter((row) => row.status === 'running');
          }
        }
        return noRows;
      }
      const byId = new Map(messages.map((message) => [message.messageId, message]));
      const visited = new Set<string>();
      const rows: TaskRow[] = [];
      for (let message = byId.get(tailId); message != null && !visited.has(message.messageId); ) {
        visited.add(message.messageId);
        if (!message.isCreatedByUser && message.conversationId === conversationId) {
          if (isSubmitting && message.messageId === tailId) {
            rows.push(...rowsForMessage(message, true));
          } else {
            let cached = cachedHistory.get(message);
            if (cached == null) {
              cached = rowsForMessage(message, false);
              cachedHistory.set(message, cached);
            }
            rows.push(...cached);
          }
        }
        message = message.parentMessageId == null ? undefined : byId.get(message.parentMessageId);
      }
      return rows.length === 0 ? noRows : rows;
    },
    [conversationId, isSubmitting, open, tailId],
  );
  const { data = noRows } = useQuery<TMessage[], unknown, TaskRow[]>({
    queryKey: [QueryKeys.messages, conversationId],
    enabled: false,
    select,
  });
  return data;
}

export function useSessionSubagentSelection(
  selection: ActiveSubagentPanel,
  latestMessageId: string | null,
  isSubmitting: boolean,
): ActiveSubagentPanel | null {
  const { parentConversationId, parentMessageId, partIndex, toolCallId } = selection;
  const stepId = selection.sessionPart?.stepId;
  const liveAttachments = useStreamedAttachments(parentMessageId);
  const hasLiveAttachments = (liveAttachments?.length ?? 0) > 0;
  const select = useCallback(
    (messages: TMessage[]) => {
      const message = messages.find(
        (candidate) =>
          candidate.conversationId === parentConversationId &&
          candidate.messageId === parentMessageId &&
          !candidate.isCreatedByUser,
      );
      const parts = message?.content;
      if (parts == null) return null;
      const matches = (part: StoredContentPart | undefined) => {
        const call = foregroundCall(part);
        return call?.tool.id === toolCallId && (stepId == null || call.tool.stepId === stepId);
      };
      let position = partIndex;
      if (getPartKeyIndex(parts[position], position) !== partIndex || !matches(parts[position])) {
        position = parts.findIndex(
          (part, index) => getPartKeyIndex(part, index) === partIndex && matches(part),
        );
      }
      // Server refreshes can drop client-only indexes. Only follow a unique matching step.
      if (position < 0 && stepId != null) {
        const candidates = parts.flatMap((part, index) => (matches(part) ? [index] : []));
        if (candidates.length === 1) position = candidates[0];
      }
      const call = position < 0 ? null : foregroundCall(parts[position]);
      if (call == null) return null;
      const attachments = message?.attachments;
      return {
        call,
        position,
        content: hasLiveAttachments || (attachments?.length ?? 0) > 0 ? parts : undefined,
        attachments,
      };
    },
    [parentConversationId, parentMessageId, partIndex, toolCallId, stepId, hasLiveAttachments],
  );
  // Unrelated reply text leaves the selected call unchanged.
  const { data: selected } = useQuery<TMessage[], unknown, ReturnType<typeof select>>({
    queryKey: [QueryKeys.messages, parentConversationId],
    enabled: false,
    select,
  });
  const { call, position, content, attachments: messageAttachments } = selected ?? {};
  const attachments = useMemo(
    () =>
      partitionWorkspaceChanges(mergeAttachments(messageAttachments, liveAttachments))
        .inlineAttachments,
    [messageAttachments, liveAttachments],
  );
  const liveCalls = useLiveSubagentToolCalls(content, attachments, parentMessageId, undefined, 0);
  const owners = useMemo(() => toolCallStepOwners(content), [content]);
  const byToolCall = useMemo(() => mapAttachments(attachments), [attachments]);
  const liveRouting = useMemo(
    () => routeNestedAttachments(content, attachments, liveCalls, byToolCall, owners),
    [content, attachments, liveCalls, byToolCall, owners],
  );
  const filesInDoubt = useMemo(() => attachmentScopes(liveRouting.inDoubt), [liveRouting]);
  const storedCalls = useStoredSubagentHints(
    content,
    filesInDoubt,
    parentConversationId,
    parentMessageId,
    useSubagentAttachmentCallsQueries,
  );
  return useMemo(() => {
    if (call == null || position == null) return null;
    const { tool, args } = call;
    const part = content?.[position] ?? call.part;
    let routing = liveRouting;
    if (storedCalls.size > 0) {
      const merged = new Map(liveCalls);
      for (const [index, calls] of storedCalls) {
        merged.set(index, [...(merged.get(index) ?? []), ...calls]);
      }
      routing = routeNestedAttachments(content, attachments, merged, byToolCall, owners);
    }
    const nested = routing.nested.get(part) ?? [];
    const claimed = new Set([...routing.nested.values()].flat());
    const own = acceptedAttachments(part, byToolCall, owners) ?? [];
    const files = [...nested, ...own.filter((file) => !claimed.has(file))];
    return {
      ...selection,
      partIndex: position,
      progressPartIndex: selection.progressPartIndex ?? selection.partIndex,
      subagentType: args.subagentType ?? selection.subagentType,
      subagentIdentity: tool.subagentIdentity,
      prompt: args.prompt,
      legacyOutput: tool.output,
      persistedContent: tool.subagent_content,
      attachments: files,
      initialProgress: tool.progress ?? 0.1,
      isSubmitting: isSubmitting && latestMessageId === parentMessageId,
      runStepStatus: tool.runStepStatus,
      contentPreview: hasToolCallPreview(tool)
        ? { revision: getToolCallPreviewRevision(tool), stepId: tool.stepId, agentId: part.agentId }
        : undefined,
    };
  }, [
    call,
    position,
    selection,
    storedCalls,
    liveRouting,
    liveCalls,
    content,
    attachments,
    byToolCall,
    owners,
    isSubmitting,
    latestMessageId,
    parentMessageId,
  ]);
}
