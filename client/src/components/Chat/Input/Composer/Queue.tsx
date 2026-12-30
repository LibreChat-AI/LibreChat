import { memo } from 'react';
import { useCompactionPhase } from '@librechat/chat/react';
import { ComposerQueue } from '@librechat/chat/components';
import type { ComposerQueueProps } from '@librechat/chat/components';
import useQueueDrafts from './useQueueDrafts';

export default memo(function Queue({
  isSubmitting,
  ...props
}: Omit<ComposerQueueProps, 'compactionQueued'> & { isSubmitting: boolean }) {
  const phase = useCompactionPhase(props.conversationId);
  useQueueDrafts(props.steering.queueKey, props.steering.enabled);
  const compactionQueued = isSubmitting && phase === 'queued';
  if (!props.steering.enabled && !compactionQueued) return null;
  return <ComposerQueue {...props} compactionQueued={compactionQueued} />;
});
