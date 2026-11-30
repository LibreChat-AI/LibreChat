import { ExpandingToggle } from '~/components/ui';
import { useLocalize } from '~/hooks';

/** The app-wide auto-send preference, supplied by the host that renders the prompts panel. */
export interface AutoSend {
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
}

/** Whether picking a prompt sends it straight away. */
export default function AutoSendPrompt({ pressed, onPressedChange }: AutoSend) {
  const localize = useLocalize();
  return (
    <ExpandingToggle
      label={localize('com_nav_auto_send_prompts')}
      pressed={pressed}
      onPressedChange={onPressedChange}
    />
  );
}
