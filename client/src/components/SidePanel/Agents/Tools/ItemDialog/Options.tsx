import { useLayoutEffect, useRef } from 'react';
import { InfoHoverCard } from '@librechat/client';
import { Captions, ChevronDown, Clock, Code2, Shield, Zap } from 'lucide-react';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';

interface Props {
  defer: boolean;
  programmatic: boolean;
  background: boolean;
  intent: boolean;
  approvals: boolean;
  summary?: boolean;
}

export default function Options(props: Props) {
  const { defer, programmatic, background, intent, approvals, summary } = props;
  const localize = useLocalize();
  const workspace = useWorkspace();
  const header = useRef<HTMLDivElement>(null);
  // Let the browser size columns for translated words, then reuse the tracks below the header.
  useLayoutEffect(() => {
    const row = header.current;
    const table = row?.closest<HTMLElement>('[data-options]');
    if (!row || !table || typeof ResizeObserver === 'undefined') return;
    const align = () =>
      table.style.setProperty('--option-columns', getComputedStyle(row).gridTemplateColumns);
    const observer = new ResizeObserver(align);
    for (const cell of row.children) observer.observe(cell);
    align();
    return () => {
      observer.disconnect();
      table.style.removeProperty('--option-columns');
    };
  }, [defer, programmatic, background, intent, localize, summary]);
  const options = [
    [defer, Clock, localize('com_ui_mcp_defer'), localize('com_ui_mcp_click_to_defer')],
    [
      programmatic,
      Code2,
      localize('com_ui_mcp_code_only'),
      localize('com_ui_mcp_click_to_programmatic') +
        ' ' +
        localize('com_ui_mcp_programmatic_requires_code'),
    ],
    [
      background,
      Zap,
      localize('com_ui_mcp_background'),
      localize('com_ui_mcp_click_to_background'),
    ],
    [intent, Captions, localize('com_ui_mcp_intent_short'), localize('com_ui_mcp_click_to_intent')],
    [
      true,
      Shield,
      localize('com_ui_mcp_approval'),
      localize(approvals ? 'com_ui_mcp_approval_help' : 'com_ui_tool_approval_disabled'),
    ],
  ] as const;
  const shown = options.filter(([show]) => show);

  if (!summary) {
    return (
      <div
        ref={header}
        className="text-text-secondary grid auto-cols-[minmax(min-content,1fr)] grid-flow-col justify-end gap-x-0.5 pe-1 text-(length:--heading-size) font-medium tracking-tight text-balance [--heading-size:min(var(--text-2xs),3.5cqw)] @[39rem]:auto-cols-[minmax(min-content,5.25rem)] @[39rem]:pe-9 @[39rem]:text-xs @[39rem]:tracking-normal"
      >
        {shown.map(([, , name, help]) => (
          <InfoHoverCard
            key={name}
            label={name}
            text={help}
            className="min-h-8 min-w-7 @[39rem]:min-h-6 [&_svg]:size-3.5"
          >
            <span>{name}</span>
          </InfoHoverCard>
        ))}
      </div>
    );
  }
  const label = localize('com_ui_mcp_options_help');
  return (
    <InfoHoverCard
      side={ESide.Top}
      label={label}
      className="group min-h-8 w-full justify-between [&_svg]:size-3.5"
      contentClassName={
        workspace ? 'w-(--radix-hover-card-trigger-width)' : 'w-[min(34rem,90vw)] max-w-none'
      }
      content={
        <dl className="space-y-2">
          {shown.map(([, Icon, name, help]) => (
            <div key={name}>
              <dt className="flex items-center gap-2 font-medium">
                <Icon aria-hidden="true" className="size-4" />
                {name}
              </dt>
              <dd className="text-text-secondary ps-6">{help}</dd>
            </div>
          ))}
        </dl>
      }
    >
      <span className="text-text-secondary text-sm font-medium">{label}</span>
      <ChevronDown
        className={workspace ? 'group-data-[state=open]:rotate-180' : 'rotate-180'}
        aria-hidden="true"
      />
    </InfoHoverCard>
  );
}
