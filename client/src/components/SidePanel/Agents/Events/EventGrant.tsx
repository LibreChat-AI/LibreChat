import { useState } from 'react';
import isEqual from 'lodash/isEqual';
import type { CodeWorkspaceSelection, Subscription } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type { GrantCopy } from '~/components/MCP/GrantDialog';
import {
  useEventGrant,
  useEventGrantMutations,
  useEventSubscriptionMutations,
} from '~/data-provider/Events';
import GrantDialog from '~/components/MCP/GrantDialog';
import { WorkspaceFields } from './Workspaces';
import { eventErrorLabel } from './labels';
import { useLocalize } from '~/hooks';

const copy: GrantCopy = {
  title: 'com_ui_events_grant_title',
  boundary: 'com_ui_events_grant_boundary',
  status: {
    missing: 'com_ui_events_grant_missing',
    changed: 'com_ui_events_grant_changed',
    unsupported: 'com_ui_events_grant_unsupported',
  },
  required: 'com_ui_events_grant_required',
  confirmed: 'com_ui_events_grant_confirmed',
};

/** What runs an event subscription starts may use, as its owner allows them. */
export default function EventGrant({
  canConfirm,
  fromChat = false,
  subscription,
  workspaces,
  name,
  onOpenChange,
  onUpdated,
  triggerRef,
}: {
  /** Without it the grant is shown and can be revoked, but not made or renewed. */
  canConfirm: boolean;
  fromChat?: boolean;
  subscription: Subscription;
  workspaces: boolean;
  name: string;
  onOpenChange: (open: boolean) => void;
  /** Called after saving workspace selections so a host editor can keep its revision baseline aligned. */
  onUpdated?: (updated: Subscription, previousRevision: number) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const { id, agentId } = subscription;
  const [saved, setSaved] = useState<Subscription>();
  const current = saved != null && saved.revision > subscription.revision ? saved : subscription;
  const [draft, setDraft] = useState<Subscription | null>(null);
  const { update } = useEventSubscriptionMutations(agentId);
  const query = useEventGrant(id);
  const { confirm, revoke } = useEventGrantMutations(id);
  const busy = confirm.isLoading || revoke.isLoading;
  const selections = current.codeWorkspaces ?? null;
  const edit = (editing: boolean) => {
    update.reset();
    setDraft(editing ? current : null);
  };
  const save = (next: CodeWorkspaceSelection[] | null) => {
    if (!canConfirm || busy || update.isLoading) return;
    const before = draft ?? current;
    if (isEqual(before.codeWorkspaces ?? null, next)) {
      edit(false);
      return;
    }
    update.mutate(
      { id, payload: { codeWorkspaces: next, expectedRevision: before.revision } },
      {
        onSuccess: (updated) => {
          setSaved(updated);
          setDraft(null);
          onUpdated?.(updated, before.revision);
        },
      },
    );
  };
  return (
    <GrantDialog
      canConfirm={canConfirm}
      blocked={draft != null || update.isLoading}
      subjectKey={`${id}:${current.revision}`}
      longest
      listed
      unticked={fromChat}
      source={{ query, confirm, revoke }}
      copy={copy}
      name={name}
      onOpenChange={onOpenChange}
      triggerRef={triggerRef}
    >
      {workspaces && (
        <>
          <WorkspaceFields
            agentId={agentId}
            selections={draft != null ? (draft.codeWorkspaces ?? null) : selections}
            editing={draft != null}
            onEdit={edit}
            onChange={save}
            readOnly={!canConfirm}
            disabled={busy}
            saving={update.isLoading}
            persists
          />
          {update.isError && <p role="alert">{localize(eventErrorLabel(update.error))}</p>}
        </>
      )}
    </GrantDialog>
  );
}
