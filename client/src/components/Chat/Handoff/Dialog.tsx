import { useId, useMemo, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { Bot } from 'lucide-react';
import { isAxiosError } from 'axios';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  dataService,
  isEphemeralAgentId,
  MutationKeys,
  PermissionBits,
  QueryKeys,
} from 'librechat-data-provider';
import {
  EmptyState,
  Button,
  fieldBase,
  Label,
  OGDialog,
  OGDialogTemplate,
  Textarea,
  useLocalize,
} from '@librechat/client';
import type { HandoffProposal } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { clearRefusedHandoff, handoffState, readHandoff } from './state';
import { useListAgentsQuery } from '~/data-provider/Agents/queries';
import { getResponseErrorCode } from '~/utils/errors';

const permissions = { requiredPermission: PermissionBits.VIEW };
type Props = {
  user: string;
  conversation: string;
  anchor?: string;
  lineage: string[] | null;
  onClose: () => void;
  onStartFresh: () => void;
  triggerRef: RefObject<HTMLButtonElement>;
};

export default function HandoffDialog({
  user,
  conversation,
  anchor,
  lineage,
  onClose,
  onStartFresh,
  triggerRef,
}: Props) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const id = useId();
  const { receipt, key } = useMemo(() => handoffState(user, conversation), [user, conversation]);
  const [saved, save] = useAtom(receipt);
  const [input, setInput] = useState('');
  const [target, setTarget] = useState('');
  const [review, setReview] = useState<{
    proposal: HandoffProposal;
    input: string;
    target: string;
    name: string;
  }>();
  const [storageError, setStorageError] = useState(false);
  const locked = useRef(false);
  const agents = useListAgentsQuery(permissions, { enabled: !saved && !review && lineage != null });
  const targets = agents.data?.data.filter((agent) => !isEphemeralAgentId(agent.id));
  const selected = targets?.find((agent) => agent.id === target);
  const proposal = useMutation({
    mutationKey: [MutationKeys.handoffProposal],
    mutationFn: dataService.proposeHandoff,
    retry: false,
  });
  const confirm = useMutation({
    mutationKey: [MutationKeys.handoffConfirmation],
    mutationFn: dataService.confirmHandoff,
    retry: false,
    onSuccess: (result, { id }) => {
      save({ id, outcome: 'status' in result ? 'admitted' : 'copied' });
      void queryClient.invalidateQueries([QueryKeys.allConversations]);
    },
    onError: (error, { id }) => {
      if (
        isAxiosError<{ code?: string; freshProposal?: boolean }>(error) &&
        error.response?.status === 403 &&
        error.response.data?.code === 'HANDOFF_DENIED' &&
        error.response.data.freshProposal === true
      ) {
        save({ id, outcome: 'refused' });
      }
    },
    onSettled: () => {
      setReview(undefined);
      setInput('');
      setTarget('');
    },
  });
  const status = useQuery({
    queryKey: [QueryKeys.handoffReceipt, user, saved?.id],
    queryFn: ({ signal }) => dataService.getHandoffReceipt(saved?.id ?? '', signal),
    enabled: saved != null && !confirm.isLoading,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const busy = proposal.isLoading || confirm.isLoading;
  const receiptData = status.isError ? undefined : status.data;
  let result: Parameters<typeof localize>[0] = 'com_ui_handoff_unconfirmed';
  if (confirm.isLoading) result = 'com_ui_handoff_confirming';
  else if (status.isFetching) result = 'com_ui_handoff_checking';
  else if (receiptData?.status === 'settled') result = 'com_ui_handoff_settled';
  else if (status.isError && getResponseErrorCode(status.error) === 'HANDOFF_DENIED') {
    result = 'com_ui_handoff_receipt_denied';
  } else if (saved?.outcome === 'admitted') result = 'com_ui_handoff_admitted';
  else if (receiptData?.status === 'copied' || saved?.outcome === 'copied') {
    result = 'com_ui_handoff_copied';
  } else if (saved?.outcome === 'refused') result = 'com_ui_handoff_denied';
  const copy =
    status.isError || !receiptData || receiptData.status === 'pending'
      ? undefined
      : receiptData.conversationId;

  function preview() {
    if (!anchor || !lineage || !selected || !input.trim() || locked.current) return;
    if (proposal.isLoading) return;
    proposal.mutate(
      { conversationId: conversation, anchor, lineage, targetAgent: target, input },
      {
        onSuccess: (data) => {
          if (
            data.messages.length === lineage.length &&
            data.messages.every((row, i) => row.messageId === lineage[i])
          ) {
            setReview({ proposal: data, input, target, name: selected.name ?? target });
          } else {
            setStorageError(true);
          }
          proposal.reset();
        },
      },
    );
  }

  function submit() {
    if (!review || locked.current) return;
    const {
      proposal: { id },
      input,
    } = review;
    try {
      const existing = readHandoff(key);
      if (existing) {
        save(existing);
        return;
      }
      // Write synchronously before the one-shot request, including across reloads.
      sessionStorage.setItem(key, JSON.stringify({ id }));
    } catch {
      setStorageError(true);
      return;
    }
    locked.current = true;
    save({ id });
    confirm.mutate({ id, input });
  }

  function startFresh() {
    if (busy || saved?.outcome !== 'refused') return;
    try {
      if (!clearRefusedHandoff(key, saved.id)) return;
    } catch {
      setStorageError(true);
      return;
    }
    confirm.reset();
    proposal.reset();
    setStorageError(false);
    save(null);
    locked.current = false;
    onStartFresh();
  }

  return (
    <OGDialog open triggerRef={triggerRef} onOpenChange={(open) => !open && !busy && onClose()}>
      <OGDialogTemplate
        title={localize('com_ui_handoff')}
        description={localize(saved ? 'com_ui_handoff_status' : 'com_ui_handoff_description')}
        cancelDisabled={busy}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        showCancelButton={!saved}
        selection={
          saved ? (
            <Button onClick={onClose} disabled={busy}>
              {localize('com_ui_close')}
            </Button>
          ) : (
            <Button
              variant="submit"
              onClick={review ? submit : preview}
              disabled={
                busy || storageError || (!review && (!selected || !input.trim() || !lineage))
              }
            >
              {localize(review ? 'com_ui_handoff_confirm' : 'com_ui_handoff_review')}
            </Button>
          )
        }
        main={
          <div className="flex flex-col gap-3 text-sm">
            {saved && (
              <>
                <p role="status">{localize(result)}</p>
                {copy && (
                  <Link className="underline" to={`/c/${encodeURIComponent(copy)}`}>
                    {localize('com_ui_handoff_open_copy')}
                  </Link>
                )}
                {saved.outcome === 'refused' && !busy && (
                  <Button variant="outline" onClick={startFresh}>
                    {localize('com_ui_handoff_start_fresh')}
                  </Button>
                )}
                {!busy && result !== 'com_ui_handoff_settled' && (
                  <Button
                    variant="outline"
                    disabled={status.isFetching}
                    onClick={() => void status.refetch()}
                  >
                    {localize('com_ui_handoff_check')}
                  </Button>
                )}
              </>
            )}
            {!saved && review && (
              <>
                <p>
                  {localize('com_ui_handoff_target')}: {review.name} ({review.target})
                </p>
                <p className="break-words whitespace-pre-wrap">
                  {localize('com_ui_handoff_input')}: {review.input}
                </p>
                <details open>
                  <summary>{localize('com_ui_handoff_transcript')}</summary>
                  <ol
                    className="max-h-60 list-decimal overflow-y-auto ps-6"
                    tabIndex={0}
                    aria-label={localize('com_ui_handoff_transcript')}
                  >
                    {review.proposal.messages.map((message) => (
                      <li key={message.messageId} className="my-2 break-words whitespace-pre-wrap">
                        <strong>
                          {message.sender ||
                            localize(
                              message.isCreatedByUser
                                ? 'com_ui_handoff_user'
                                : 'com_ui_handoff_assistant',
                            )}
                        </strong>
                        {message.text && <p dir="auto">{message.text}</p>}
                        {message.parts.map((part, index) => (
                          <p key={index} dir="auto">
                            {part}
                          </p>
                        ))}
                      </li>
                    ))}
                  </ol>
                </details>
              </>
            )}
            {!saved && !review && !lineage && (
              <p role="status">{localize('com_ui_handoff_selection_unavailable')}</p>
            )}
            {!saved && !review && lineage && (
              <>
                <Label variant="field" htmlFor={`${id}-target`}>
                  {localize('com_ui_handoff_target')}
                </Label>
                <select
                  className={fieldBase}
                  id={`${id}-target`}
                  value={target}
                  onChange={(event) => setTarget(event.target.value)}
                  disabled={busy}
                >
                  <option value="">{localize('com_ui_handoff_choose')}</option>
                  {targets?.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name || agent.id}
                    </option>
                  ))}
                </select>
                {agents.isFetching && (
                  <p role="status">{localize('com_ui_handoff_agents_loading')}</p>
                )}
                {!agents.isFetching && !agents.isError && !targets?.length && (
                  <div role="status">
                    <EmptyState icon={Bot} title={localize('com_ui_handoff_agents_empty')} />
                  </div>
                )}
                {agents.isError && (
                  <p role="alert">{localize('com_ui_handoff_agents_unavailable')}</p>
                )}
                <Label variant="field" htmlFor={`${id}-input`}>
                  {localize('com_ui_handoff_input')}
                </Label>
                <Textarea
                  id={`${id}-input`}
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  disabled={busy}
                  maxLength={64 * 1024}
                />
                {proposal.isLoading && <p role="status">{localize('com_ui_handoff_preparing')}</p>}
                {proposal.isError && (
                  <p role="alert">
                    {localize(
                      getResponseErrorCode(proposal.error) === 'HANDOFF_DENIED'
                        ? 'com_ui_handoff_denied'
                        : 'com_ui_handoff_unavailable',
                    )}
                  </p>
                )}
              </>
            )}
            {storageError && <p role="alert">{localize('com_ui_handoff_unavailable')}</p>}
          </div>
        }
      />
    </OGDialog>
  );
}
