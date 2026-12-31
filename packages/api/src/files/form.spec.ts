import { skillFileMultipartLimits, skillImportMultipartLimits } from '~/skills/limits';
import { formLimits, MAX_FORM_FIELDS } from './form';

describe('formLimits', () => {
  it('always sets a number of text fields and keeps the other limits', () => {
    expect(formLimits()).toEqual({ fields: MAX_FORM_FIELDS });
    expect(formLimits({ fileSize: 5, fieldSize: undefined })).toEqual({
      fields: MAX_FORM_FIELDS,
      fileSize: 5,
    });
  });

  it('lets a route accept fewer fields, or none', () => {
    expect(formLimits({ fields: 0 }).fields).toBe(0);
    expect(skillImportMultipartLimits(7)).toEqual({ fileSize: 7, fields: 0 });
    expect(skillFileMultipartLimits().fields).toBe(2);
  });
});
