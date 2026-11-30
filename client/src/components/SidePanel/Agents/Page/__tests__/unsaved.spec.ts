import { hasUnsavedEdits } from '../unsaved';

describe('hasUnsavedEdits', () => {
  it('is false for an untouched form', () => {
    expect(hasUnsavedEdits({}, { name: 'Research' }, { name: 'Research' })).toBe(false);
  });

  it('is true while a flagged field differs from what the form was reset to', () => {
    expect(hasUnsavedEdits({ name: true }, { name: 'Renamed' }, { name: 'Research' })).toBe(true);
  });

  it('ignores a flag left behind on a field that matches what was stored', () => {
    expect(hasUnsavedEdits({ name: true }, { name: 'Renamed' }, { name: 'Renamed' })).toBe(false);
  });

  it('compares lists and nested fields by value', () => {
    const dirty = { tools: [true], support_contact: { name: true } };
    const stored = { tools: ['ask_user'], support_contact: { name: 'Ada', email: '' } };
    expect(hasUnsavedEdits(dirty, { ...stored, tools: ['ask_user'] }, stored)).toBe(false);
    expect(hasUnsavedEdits(dirty, { ...stored, tools: ['ask_user', 'web_search'] }, stored)).toBe(
      true,
    );
  });

  it('treats an empty value and a missing one as the same', () => {
    expect(hasUnsavedEdits({ description: true }, { description: null }, {})).toBe(false);
  });

  it('leaves out form state that is never stored', () => {
    const dirty = { agent: { label: true }, conversation_starter_draft: true };
    expect(hasUnsavedEdits(dirty, { conversation_starter_draft: 'Hi' }, {})).toBe(false);
  });

  it('counts a pending avatar upload or removal', () => {
    expect(hasUnsavedEdits({}, { avatar_action: 'upload' }, {})).toBe(true);
    expect(hasUnsavedEdits({}, { avatar_action: 'reset' }, {})).toBe(true);
    expect(hasUnsavedEdits({}, { avatar_action: null }, {})).toBe(false);
  });
});
