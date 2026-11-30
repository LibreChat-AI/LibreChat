import { useRecoilState } from 'recoil';
import { PromptsAccordion } from '~/components/Prompts';
import store from '~/store';

/** Hosts the prompts panel with the app-wide auto-send preference, which settings and
 *  message submission also read, so the prompts feature never reaches for the store. */
export default function PromptsPanel() {
  const [pressed, onPressedChange] = useRecoilState(store.autoSendPrompts);
  return <PromptsAccordion autoSend={{ pressed, onPressedChange }} />;
}
