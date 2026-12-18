import { useState, useEffect } from 'react';
import { useRecoilState, useRecoilValue } from 'recoil';
import { Slider, InputNumber, Switch } from '@librechat/client';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';
import store from '~/store';

export default function AutoSendTextSelector() {
  const localize = useLocalize();

  const speechToText = useRecoilValue(store.speechToText);
  const [autoSendText, setAutoSendText] = useRecoilState(store.autoSendText);

  // Local state for enabled/disabled toggle
  const [isEnabled, setIsEnabled] = useState(autoSendText !== -1);
  const [delayValue, setDelayValue] = useState(autoSendText === -1 ? 3 : autoSendText);

  // Sync local state when autoSendText changes externally
  useEffect(() => {
    setIsEnabled(autoSendText !== -1);
    if (autoSendText !== -1) {
      setDelayValue(autoSendText);
    }
  }, [autoSendText]);

  const handleToggle = (enabled: boolean) => {
    setIsEnabled(enabled);
    if (enabled) {
      setAutoSendText(delayValue);
    } else {
      setAutoSendText(-1);
    }
  };

  const handleSliderChange = (value: number[]) => {
    const newValue = value[0];
    setDelayValue(newValue);
    if (isEnabled) {
      setAutoSendText(newValue);
    }
  };

  const handleInputChange = (value: string | number | null) => {
    const parsed = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
    const newValue = Number.isNaN(parsed) ? 3 : parsed;
    setDelayValue(newValue);
    setAutoSendText(newValue);
  };

  const labelId = 'auto-send-text-label';

  return (
    <>
      <Row id={labelId} htmlFor="autoSendTextToggle" label={localize('com_nav_auto_send_text')}>
        <Switch
          id="autoSendTextToggle"
          checked={isEnabled}
          onCheckedChange={handleToggle}
          data-testid="autoSendTextToggle"
          aria-labelledby={labelId}
          disabled={!speechToText}
        />
      </Row>
      {isEnabled && (
        <Row
          id="auto-send-delay-label"
          label={localize('com_nav_setting_delay')}
          info={localize('com_nav_info_slider_default', { 0: '3 s' })}
          slider={
            <Slider
              value={[delayValue]}
              onValueChange={handleSliderChange}
              onDoubleClick={() => {
                setDelayValue(3);
                setAutoSendText(3);
              }}
              min={0}
              max={60}
              step={1}
              disabled={!speechToText}
              aria-labelledby="auto-send-delay-label"
            />
          }
        >
          <InputNumber
            value={`${delayValue} s`}
            disabled={!speechToText}
            onChange={handleInputChange}
            min={0}
            max={60}
            aria-labelledby="auto-send-delay-label"
            variant="option"
            className="w-12"
          />
        </Row>
      )}
    </>
  );
}
