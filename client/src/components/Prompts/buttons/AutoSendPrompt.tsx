import { useId } from 'react';
import { Switch, TooltipAnchor } from '@librechat/client';
import { useLocalize } from '~/hooks';

/** The app-wide auto-send preference, supplied by the host that renders the prompts panel. */
export interface AutoSend {
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
}

/** Whether picking a prompt sends it straight away. */
export default function AutoSendPrompt({ pressed, onPressedChange }: AutoSend) {
  const localize = useLocalize();
  const id = useId();
  return (
    <TooltipAnchor
      description={localize('com_nav_auto_send_prompts')}
      side="bottom"
      render={
        <div className="flex shrink-0 items-center gap-2">
          <span id={id} className="text-text-secondary text-sm whitespace-nowrap">
            {localize('com_ui_auto_send')}
          </span>
          <Switch checked={pressed} onCheckedChange={onPressedChange} aria-labelledby={id} />
        </div>
      }
    />
  );
}
