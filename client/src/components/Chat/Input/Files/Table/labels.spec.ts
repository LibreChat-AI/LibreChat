import { fileLabel } from './labels';

describe('file filter labels', () => {
  it('groups missing and unrecognized storage under one filter', () => {
    for (const value of [undefined, null, 'legacy', 'constructor']) {
      expect(fileLabel('source', value)).toBe('com_ui_unknown');
    }
  });

  it('distinguishes code storage from code use', () => {
    expect(fileLabel('source', 'execute_code')).toBe('com_files_storage_code');
    expect(fileLabel('context', 'execute_code')).toBe('com_files_code_workspace');
  });
});
