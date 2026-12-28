import type { TModelSelectProps } from '~/common';
import usePresetSettings from './usePresetSettings';

export default function AnthropicSettings(props: TModelSelectProps) {
  return usePresetSettings(props);
}
