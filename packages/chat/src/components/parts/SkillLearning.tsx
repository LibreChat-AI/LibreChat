import { useState } from 'react';
import { Check } from 'lucide-react';
import { Button, useLocalize } from '@librechat/client';
import type { TSkillLearningStamp } from 'librechat-data-provider';
import { useMessagePartsHost } from '../../react/host';

type Status = 'idle' | 'pending' | 'done' | 'conflict' | 'failed';

/** Says that an agent's edit changed a skill under learning, and for an automatic one offers
 *  Undo. The edit is restored only while it is still the skill's latest, so a later edit is
 *  never discarded: a skill that moved on points to its history instead. */
export default function SkillLearning({
  stamp,
}: {
  stamp: TSkillLearningStamp;
}): React.JSX.Element {
  const localize = useLocalize();
  const { useSkillUndo } = useMessagePartsHost();
  const host = useSkillUndo?.();
  const [status, setStatus] = useState<Status>('idle');
  const suggested = stamp.verdict === 'suggested';
  const automatic = stamp.verdict === 'automatic';

  const undo = async () => {
    if (!host || stamp.verdict === 'suggested' || status === 'pending') {
      return;
    }
    setStatus('pending');
    try {
      setStatus(await host.undo(stamp));
    } catch {
      setStatus('failed');
    }
  };

  let idle: 'com_ui_skill_improved' | 'com_ui_skill_updated_reviewed' | 'com_ui_skill_suggested' =
    'com_ui_skill_updated_reviewed';
  if (suggested) {
    idle = 'com_ui_skill_suggested';
  } else if (automatic) {
    idle = 'com_ui_skill_improved';
  }
  const text = {
    idle,
    pending: 'com_ui_skill_improved',
    done: 'com_ui_skill_undo_done',
    conflict: 'com_ui_skill_undo_stale',
    failed: 'com_ui_skill_undo_error',
  } as const;

  return (
    <div
      role="status"
      className="text-text-secondary my-1 flex min-h-5 flex-wrap items-center gap-x-2 text-xs"
    >
      {status === 'done' && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
      <span>{localize(text[status])}</span>
      {host && automatic && (status === 'idle' || status === 'failed') && (
        <Button type="button" variant="inline-link" onClick={undo}>
          {localize('com_ui_undo')}
        </Button>
      )}
      {host && suggested && (
        <Button type="button" variant="inline-link" onClick={() => host.open(stamp.skillId)}>
          {localize('com_ui_skill_open')}
        </Button>
      )}
      {host && status === 'conflict' && (
        <Button type="button" variant="inline-link" onClick={() => host.open(stamp.skillId)}>
          {localize('com_ui_skill_history_view')}
        </Button>
      )}
    </div>
  );
}
