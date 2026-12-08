import { useId } from 'react';
import { Button, InfoHoverCard, ESide, useToastContext } from '@librechat/client';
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
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center space-x-2">
        <div id={`${id}-label`} className="text-text-primary text-sm">
          {localize('com_nav_speech_input_preset')}
        </div>
        <span id={`${id}-description`} className="sr-only">
          {localize('com_nav_info_speech_input_preset')}
        </span>
        <InfoHoverCard side={ESide.Bottom} text={localize('com_nav_info_speech_input_preset')} />
      </div>
      <Button
        type="button"
        variant="outline"
        className="shrink-0"
        aria-describedby={`${id}-label ${id}-description`}
        onClick={applyPreset}
        disabled={!enabled}
      >
        {localize('com_nav_apply_speech_input_preset')}
      </Button>
    </div>
  );
}
