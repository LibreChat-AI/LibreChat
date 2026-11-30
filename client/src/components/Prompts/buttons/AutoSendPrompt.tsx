import { useRecoilState } from 'recoil';
import { ExpandingToggle } from '~/components/ui';
import { useLocalize } from '~/hooks';
import store from '~/store';

/** Whether picking a prompt sends it straight away. */
export default function AutoSendPrompt() {
  const localize = useLocalize();
  const [autoSendPrompts, setAutoSendPrompts] = useRecoilState<boolean>(store.autoSendPrompts);

  return (
    <ExpandingToggle
      label={localize('com_nav_auto_send_prompts')}
      pressed={autoSendPrompts}
      onPressedChange={setAutoSendPrompts}
    />
  );
}
