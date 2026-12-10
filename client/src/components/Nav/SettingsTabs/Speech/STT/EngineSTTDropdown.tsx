import React from 'react';
import { Dropdown } from '@librechat/client';
import { useRecoilState, useRecoilValue } from 'recoil';
import useBrowserSTTBlock from '~/hooks/Input/useBrowserSTTBlock';
import { useLocalize } from '~/hooks';
import store from '~/store';

interface EngineSTTDropdownProps {
  external: boolean;
}

const EngineSTTDropdown: React.FC<EngineSTTDropdownProps> = ({ external }) => {
  const localize = useLocalize();
  const [engineSTT, setEngineSTT] = useRecoilState<string>(store.engineSTT);
  const speechToText = useRecoilValue(store.speechToText);

  const blocked = useBrowserSTTBlock() != null;
  const browser = { value: 'browser', label: localize('com_nav_browser'), disabled: blocked };
  const endpointOptions = external
    ? [browser, { value: 'external', label: localize('com_nav_external') }]
    : [browser];

  const handleSelect = (value: string) => {
    setEngineSTT(value);
  };

  const labelId = 'engine-stt-dropdown-label';

  const reasonId = 'engine-stt-dropdown-reason';

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <div id={labelId}>{localize('com_nav_engine')}</div>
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
      </div>
      {blocked && (
        <p id={reasonId} className="text-text-secondary text-xs">
          {localize(
            external ? 'com_ui_speech_not_supported_use_external' : 'com_ui_speech_not_supported',
          )}
        </p>
      )}
    </div>
  );
};

export default EngineSTTDropdown;
