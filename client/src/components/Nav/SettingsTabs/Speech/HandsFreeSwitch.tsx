import useHandsFreeSetting from '~/hooks/Input/useHandsFreeSetting';
import { handsFreeAtom } from '~/store/speech';
import ToggleSwitch from '../ToggleSwitch';
import { useLocalize } from '~/hooks';
import i18n from '~/locales/i18n';

export default function HandsFreeSwitch() {
  const localize = useLocalize();
  const { enabled, missing } = useHandsFreeSetting();
  const names = new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
    missing.map((key) => localize(key)),
  );

  return (
    <ToggleSwitch
      stateAtom={handsFreeAtom}
      localizationKey={'com_nav_hands_free' as const}
      hoverCardText={'com_nav_info_hands_free' as const}
      description={
        enabled && missing.length > 0
          ? localize('com_nav_hands_free_needs', { 0: names })
          : undefined
      }
      switchId="handsFreeConversation"
    />
  );
}
