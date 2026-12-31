import type { VisualWords } from 'librechat-data-provider';

/** The phrase each word of a visual is translated with. */
type Phrase =
  | 'com_ui_yes'
  | 'com_ui_no'
  | 'com_ui_visual_estimate'
  | 'com_ui_visual_hidden'
  | 'com_ui_visual_overlap'
  | 'com_ui_visual_recommended'
  | 'com_ui_visual_now';

/** The words beside the model's own in the reader's language, for a drawing, a copy or an export. */
export const visualWords = (localize: (phrase: Phrase) => string): VisualWords => ({
  yes: localize('com_ui_yes'),
  no: localize('com_ui_no'),
  estimate: localize('com_ui_visual_estimate'),
  hidden: localize('com_ui_visual_hidden'),
  overlap: localize('com_ui_visual_overlap'),
  recommended: localize('com_ui_visual_recommended'),
  now: localize('com_ui_visual_now'),
});
