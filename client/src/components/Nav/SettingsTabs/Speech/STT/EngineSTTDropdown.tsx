import React from 'react';
import { Dropdown } from '@librechat/client';
import { useRecoilState, useRecoilValue } from 'recoil';
import useBrowserSTTBlock from '~/hooks/Input/useBrowserSTTBlock';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';
import store from '~/store';

interface EngineSTTDropdownProps {
  external: boolean;
  /** Whether the admin configured live transcription (`speech.stt.openai.realtime`). */
  realtime?: boolean;
}

const EngineSTTDropdown: React.FC<EngineSTTDropdownProps> = ({ external, realtime = false }) => {
  const localize = useLocalize();
  const [engineSTT, setEngineSTT] = useRecoilState<string>(store.engineSTT);
  const speechToText = useRecoilValue(store.speechToText);

  const blocked = useBrowserSTTBlock() != null;
  const endpointOptions: { value: string; label: string; disabled?: boolean }[] = [
    { value: 'browser', label: localize('com_nav_browser'), disabled: blocked },
  ];
  if (external) {
    endpointOptions.push({ value: 'external', label: localize('com_nav_external') });
  }
  if (external && realtime) {
    endpointOptions.push({ value: 'realtime', label: localize('com_nav_live') });
  }

  const handleSelect = (value: string) => {
    setEngineSTT(value);
  };

  const labelId = 'engine-stt-dropdown-label';

  const reasonId = 'engine-stt-dropdown-reason';

  return (
    <Row
      id={labelId}
      label={localize('com_nav_engine')}
      description={
        blocked ? (
          <span id={reasonId}>
            {localize(
              external ? 'com_ui_speech_not_supported_use_external' : 'com_ui_speech_not_supported',
            )}
          </span>
        ) : undefined
      }
    >
      <Dropdown
        value={engineSTT}
        onChange={handleSelect}
        options={endpointOptions}
        sizeClasses="w-[min(11.25rem,90vw)]"
        testId="EngineSTTDropdown"
        className="z-50"
        aria-labelledby={labelId}
        aria-describedby={blocked ? reasonId : undefined}
        disabled={!speechToText}
      />
    </Row>
  );
};

export default EngineSTTDropdown;
