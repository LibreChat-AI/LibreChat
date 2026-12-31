import React from 'react';
import { useRecoilState } from 'recoil';
import { Button, Dropdown } from '@librechat/client';
import type { Option } from '~/common';
import { useLocalize, useTTSBrowser, useTTSExternal } from '~/hooks';
import Row from '~/components/Nav/Settings/Row';
import { logger } from '~/utils';
import store from '~/store';

function VoiceRow({
  kind,
  voices,
  voice,
  onChange,
  isLoading = false,
  disabled,
}: {
  kind: 'Browser' | 'External';
  voices: (string | Option)[];
  voice?: string;
  onChange: (value: string) => void;
  isLoading?: boolean;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const slug = `${kind.toLowerCase()}-voice-dropdown`;
  const labelId = `${slug}-label`;

  if (voices.length === 0) {
    return (
      <Row id={labelId} label={localize('com_nav_voice_select')}>
        <span role="status" aria-labelledby={labelId} className="text-text-secondary text-sm">
          {localize(isLoading ? 'com_ui_loading' : 'com_nav_voice_none')}
        </span>
      </Row>
    );
  }

  const handleVoiceChange = (newValue?: string | Option) => {
    logger.log(`${kind} Voice changed:`, newValue);
    const newVoice = typeof newValue === 'string' ? newValue : newValue?.value;
    if (newVoice != null) {
      return onChange(newVoice.toString());
    }
  };

  return (
    <Row id={labelId} label={localize('com_nav_voice_select')}>
      <Dropdown
        key={`${slug}-${voices.length}`}
        value={voice ?? ''}
        options={voices}
        onChange={handleVoiceChange}
        minWidth="12.5rem"
        sizeClasses="max-w-[min(25rem,90vw)]"
        testId={`${kind}VoiceDropdown`}
        className="z-50"
        aria-labelledby={labelId}
        disabled={disabled}
      />
    </Row>
  );
}

export function BrowserVoiceDropdown({ disabled = false }: { disabled?: boolean }) {
  const { voices = [] } = useTTSBrowser();
  const [voice, setVoice] = useRecoilState(store.voice);
  return (
    <VoiceRow
      kind="Browser"
      voices={voices}
      voice={voice}
      onChange={setVoice}
      disabled={disabled}
    />
  );
}

export function ExternalVoiceDropdown({ disabled = false }: { disabled?: boolean }) {
  const localize = useLocalize();
  const { voices, voicesQuery } = useTTSExternal();
  const [voice, setVoice] = useRecoilState(store.voice);
  if (voices.length === 0 && voicesQuery.isError) {
    return (
      <Row
        label={localize('com_nav_voice_select')}
        description={localize('com_nav_voice_load_error')}
      >
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || voicesQuery.isFetching}
          onClick={() => void voicesQuery.refetch()}
        >
          {localize('com_ui_retry')}
        </Button>
      </Row>
    );
  }
  return (
    <VoiceRow
      kind="External"
      voices={voices}
      voice={voice}
      onChange={setVoice}
      isLoading={voicesQuery.isLoading}
      disabled={disabled}
    />
  );
}
