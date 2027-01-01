import type { RunGrantView } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { effectOf } from './access';

/** What a tool can do beyond reading, in the same words wherever it is offered. */
export default function EffectLabel({
  tool,
  tools,
}: {
  tool: string;
  tools: RunGrantView['tools'];
}) {
  const localize = useLocalize();
  const effect = effectOf(tool, tools);
  if (effect === 'reads') return null;
  return (
    <span className="text-status-warning text-xs">
      {localize(effect === 'writes' ? 'com_ui_access_writes' : 'com_ui_access_deletes')}
    </span>
  );
}
