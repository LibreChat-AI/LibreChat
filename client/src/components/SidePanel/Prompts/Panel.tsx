import { useRecoilState, useRecoilValue } from 'recoil';
import { PromptsHostContext } from '~/components/Prompts/host';
import { PromptsAccordion } from '~/components/Prompts';
import store from '~/store';

/** Hosts the prompts panel with the app-wide auto-send and production preferences, which
 *  settings and message submission also read, so the prompts feature never reaches for the store. */
export default function PromptsPanel() {
  const [pressed, onPressedChange] = useRecoilState(store.autoSendPrompts);
  const alwaysMakeProd = useRecoilValue(store.alwaysMakeProd);
  return (
    <PromptsHostContext.Provider value={{ alwaysMakeProd }}>
      <PromptsAccordion autoSend={{ pressed, onPressedChange }} />
    </PromptsHostContext.Provider>
  );
}
