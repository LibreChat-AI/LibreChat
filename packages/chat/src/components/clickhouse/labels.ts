import { useMemo } from 'react';
import { useLocalize } from '@librechat/client';
import type { BooleanLabels } from './format';

export function useBooleanLabels(): BooleanLabels {
  const localize = useLocalize();
  return useMemo(() => ({ yes: localize('com_ui_yes'), no: localize('com_ui_no') }), [localize]);
}
