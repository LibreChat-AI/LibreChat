import type { MutableRefObject } from 'react';
import type { GrantCopy } from '~/components/MCP/GrantDialog';
import {
  useScheduleMCPConsent,
  useScheduleMCPConsentMutations,
} from '~/data-provider/Schedules/consent';
import GrantDialog from '~/components/MCP/GrantDialog';

const copy: GrantCopy = {
  title: 'com_ui_schedule_consent_title',
  boundary: 'com_ui_schedule_consent_boundary',
};

/** In a chat, in the words of the window for what the chat follows. */
const chatCopy: GrantCopy = {
  title: 'com_ui_events_grant_title',
  boundary: 'com_ui_schedule_access_boundary',
  status: { missing: 'com_ui_events_grant_missing' },
  required: 'com_ui_events_grant_required',
  confirmed: 'com_ui_events_grant_confirmed',
};

/** The grant a schedule's owner makes for it. */
export default function Consent({
  canConfirm = true,
  fromChat = false,
  id,
  name,
  onOpenChange,
  triggerRef,
}: {
  canConfirm?: boolean;
  fromChat?: boolean;
  id: string;
  name: string;
  onOpenChange: (open: boolean) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const query = useScheduleMCPConsent(id);
  const { confirm, revoke } = useScheduleMCPConsentMutations(id);
  return (
    <GrantDialog
      canConfirm={canConfirm}
      longest
      unticked={fromChat}
      source={{ query, confirm, revoke }}
      copy={fromChat ? chatCopy : copy}
      name={name}
      onOpenChange={onOpenChange}
      triggerRef={triggerRef}
    />
  );
}
