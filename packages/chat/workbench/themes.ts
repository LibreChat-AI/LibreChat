import type { ChatPanelProps } from '@librechat/chat/host';
import type { View } from './view.mts';
import { fernleafTheme } from '../src/__fixtures__/theme';

export const themeOf: Record<View['theme'], ChatPanelProps['theme']> = {
  default: undefined,
  reference: fernleafTheme,
};
