import { useId } from 'react';
import { Button, useToastContext } from '@librechat/client';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

export default function Preset({ enabled, onApply }: { enabled: boolean; onApply: () => void }) {
  const id = useId();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const applyPreset = () => {
    onApply();
    showToast({ message: localize('com_nav_speech_input_preset_applied') });
  };

  return (
    <Row
      id={`${id}-label`}
      label={localize('com_nav_speech_input_preset')}
      info={localize('com_nav_info_speech_input_preset')}
    >
      <span id={`${id}-description`} className="sr-only">
        {localize('com_nav_info_speech_input_preset')}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-describedby={`${id}-label ${id}-description`}
        onClick={applyPreset}
        disabled={!enabled}
      >
        {localize('com_nav_apply_speech_input_preset')}
      </Button>
    </Row>
  );
}
