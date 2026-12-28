import type { TModelSelectProps } from '~/common';
import usePresetSettings from './usePresetSettings';

export default function BedrockSettings(props: TModelSelectProps) {
  return usePresetSettings(props);
}
