/** The largest form the app sends has 14 text fields beside its file. */
export const MAX_FORM_FIELDS: number = 32;

export interface FormLimits {
  fields: number;
  fileSize?: number;
  fieldSize?: number;
}

/** The limits an upload route gives to multer, always with a number of text fields. */
export function formLimits(limits: Partial<FormLimits> = {}): FormLimits {
  return { ...limits, fields: limits.fields ?? MAX_FORM_FIELDS };
}
