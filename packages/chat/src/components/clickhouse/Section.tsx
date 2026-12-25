import { cn } from '@librechat/client';
import { ChevronDown } from 'lucide-react';
import { Panel, Text } from '@clickhouse/click-ui';
import type { ReactElement, ReactNode } from 'react';
import useLazyCollapseBody from '../../react/parts/useLazyCollapseBody';
import useExpandCollapse from '../parts/useExpandCollapse';

/** A bordered row that opens to show what it holds. */
export function Section({
  label,
  detail,
  open,
  onToggle,
  children,
}: {
  label: string;
  /** Text at the end of the row, such as a total. */
  detail?: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}): ReactElement {
  const { ref } = useExpandCollapse(open);
  const { shouldRenderBody, handleTransitionEnd } = useLazyCollapseBody(open);
  return (
    <Panel padding="none" gap="none" radii="sm" hasBorder orientation="vertical" fillWidth>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="ch-muted flex w-full cursor-pointer items-center justify-between rounded px-3 py-2.5 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2"
      >
        <Text size="md" weight="medium">
          {label}
        </Text>
        <div className="flex items-center gap-2">
          {detail !== undefined && (
            <Text size="md" color="muted">
              {detail}
            </Text>
          )}
          <ChevronDown
            className={cn(
              'size-3.5 shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none',
              open && 'rotate-180',
            )}
            aria-hidden="true"
          />
        </div>
      </button>
      <div
        className="part-expand w-full"
        data-expanded={open}
        aria-hidden={!open}
        onTransitionEnd={handleTransitionEnd}
      >
        <div ref={ref} className="min-h-0 min-w-0 overflow-hidden">
          {(open || shouldRenderBody) && children}
        </div>
      </div>
    </Panel>
  );
}
