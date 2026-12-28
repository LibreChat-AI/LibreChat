import { memo } from 'react';
import { IconButton, useLocalize, TooltipAnchor } from '@librechat/client';
import type { NamedExoticComponent } from 'react';

type StopButtonProps = {
  stop: (e: React.MouseEvent<HTMLButtonElement>) => void;
  setShowStopButton: (value: boolean) => void;
  /** False while the abort would be a no-op (the generation epoch is not
   *  installed yet). Hiding the button then would strand the user with a run
   *  they cannot stop, so stay visible and disabled instead. */
  canStop?: boolean;
  /** Kept mounted but out of the layout (and so out of the accessibility tree)
   *  while the during-run send button owns the slot. The stop shortcut looks
   *  for this control inside the focused form, so dropping it while the user
   *  types a steer is what made the shortcut reach into another pane or do
   *  nothing at all, which is exactly when a hard stop is wanted. */
  hidden?: boolean;
  /** For a button on a surface that sits above the tooltip's own layer. */
  tooltipZIndex?: number;
};

const StopButton: NamedExoticComponent<StopButtonProps> = memo(function StopButton({
  stop,
  setShowStopButton,
  canStop = true,
  hidden = false,
  tooltipZIndex,
}: StopButtonProps) {
  const localize = useLocalize();

  return (
    <TooltipAnchor
      zIndex={tooltipZIndex}
      description={localize('com_nav_stop_generating')}
      render={
        <IconButton
          type="button"
          label={localize('com_nav_stop_generating')}
          variant="submit"
          size="theme"
          shape="composer"
          data-testid="stop-generation-button"
          hidden={hidden}
          disabled={!canStop}
          aria-label={localize('com_nav_stop_generating')}
          onClick={(e) => {
            if (!canStop) {
              return;
            }
            setShowStopButton(false);
            stop(e);
          }}
        >
          <svg
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            className="size-6"
          >
            <rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"></rect>
          </svg>
        </IconButton>
      }
    ></TooltipAnchor>
  );
});

export default StopButton;
