import type { TranslationKeys } from '~/hooks/useLocalize';
import type { MarkType } from './model';

export const NAMES: Readonly<Record<MarkType, TranslationKeys>> = {
  pen: 'com_ui_exhibit_mark_pen',
  box: 'com_ui_exhibit_mark_box',
  arrow: 'com_ui_exhibit_mark_arrow',
  pin: 'com_ui_exhibit_mark_pin',
};
