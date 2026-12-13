import { memo, useCallback } from 'react';
import { ApprovalResumeHostProvider } from '@librechat/chat/react';
import {
  ToolApproval,
  PendingToolApprovalButton as PackageButton,
  PendingToolApprovalPanel as PackagePanel,
} from '@librechat/chat/components';
import type {
  ApprovalPreviewRenderProps,
  ApprovalRequestRenderProps,
} from '@librechat/chat/components';
import type { RefObject } from 'react';
import { useChatApprovalHost } from '~/components/Chat/Messages/Content/ApprovalContext';
import AcquisitionPreview from './Acquisition';
import { useLocalize } from '~/hooks';

/**
 * The app's review panel: package chrome, with this app's decision controls in each card. The
 * panel's Continue button resumes through the host, which only this app can build from
 * the active conversation.
 */
export const PendingToolApprovalPanel = memo(function PendingToolApprovalPanel({
  conversationId,
  triggerRef,
}: {
  conversationId: string;
  /** The composer toggle that reopens the panel; collapsing returns focus to it. */
  triggerRef?: RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  const host = useChatApprovalHost();
  const renderRequest = useCallback(
    (props: ApprovalRequestRenderProps) => <ToolApproval {...props} surface="composer" />,
    [],
  );
  const renderPreview = useCallback(
    (props: ApprovalPreviewRenderProps) =>
      props.request.name === 'acquire_proxy' ? (
        <AcquisitionPreview request={props.request} raw={props.preview.body} />
      ) : undefined,
    [],
  );
  return (
    <ApprovalResumeHostProvider host={host}>
      <PackagePanel
        conversationId={conversationId}
        triggerRef={triggerRef}
        localize={localize}
        renderRequest={renderRequest}
        renderPreview={renderPreview}
      />
    </ApprovalResumeHostProvider>
  );
});

/** The composer toggle that opens the review panel. */
export const PendingToolApprovalButton = memo(function PendingToolApprovalButton({
  conversationId,
  triggerRef,
}: {
  conversationId: string;
  triggerRef?: RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  return (
    <PackageButton conversationId={conversationId} triggerRef={triggerRef} localize={localize} />
  );
});
