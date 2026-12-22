import { memo } from 'react';
import { Check } from 'lucide-react';
import { Button, TooltipAnchor } from '@librechat/client';
import type { ReactNode, Ref, NamedExoticComponent } from 'react';

export interface ToolProps {
  label: string;
  icon?: ReactNode;
  /** Whether the tool is on for the next message. Left out for a launcher, a chip that
   *  opens something instead of switching a tool, which keeps the resting outline. */
  pressed?: boolean;
  /** What a click does, shown on hover and focus: "Turn on Web Search". */
  hint: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  /** A control sharing the chip's pill after the toggle, such as Artifacts' mode menu. */
  addon?: ReactNode;
  /** Trailing glyph inside the button, such as a launcher's chevron. */
  trailing?: ReactNode;
  haspopup?: 'dialog' | 'menu';
  buttonRef?: Ref<HTMLButtonElement>;
  'data-testid'?: string;
}

/**
 * A tool on the composer bar. The whole chip is one toggle: filled while the tool is on for the
 * next message, an outline while it is only pinned there as a shortcut. There is no separate add
 * or remove control on it; pinning lives with the tool's row in the palette.
 */
function Tool({
  label,
  icon,
  pressed,
  hint,
  onClick,
  addon,
  trailing,
  haspopup,
  buttonRef,
  'data-testid': testId,
}: ToolProps): React.JSX.Element {
  return (
    /* Named like the button, as the chip it replaces was, so a reader lands on the tool by name
       when moving through the list. */
    <span
      role="listitem"
      aria-label={label}
      data-testid={testId}
      className="inline-flex max-w-full shrink-0 items-stretch"
    >
      <TooltipAnchor
        description={hint}
        render={
          <Button
            ref={buttonRef}
            type="button"
            variant="composer-tool"
            aria-pressed={pressed}
            aria-haspopup={haspopup}
            data-split={addon != null ? '' : undefined}
            onClick={onClick}
            className="min-w-0"
          >
            {icon != null && (
              <span className="relative flex shrink-0 items-center" aria-hidden="true">
                {icon}
                {/* On is also a check on the icon, so the state does not rest on colour alone. */}
                {pressed === true && (
                  <Check
                    strokeWidth={4}
                    className="bg-surface-primary text-accent-primary-hover absolute -end-1 -bottom-1 size-2.5 rounded-full p-px"
                  />
                )}
              </span>
            )}
            <span className="min-w-0 truncate">{label}</span>
            {trailing}
          </Button>
        }
      />
      {addon}
    </span>
  );
}

const MemoTool: NamedExoticComponent<ToolProps> = memo(Tool);

export default MemoTool;
