import { hasUnsavedEdits, withStarterDraft } from '../unsaved';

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
    expect(hasUnsavedEdits({ agent: { label: true } }, { agent: { label: 'A' } }, {})).toBe(false);
  });

  it('counts a pending avatar upload or removal', () => {
    expect(hasUnsavedEdits({}, { avatar_action: 'upload' }, {})).toBe(true);
    expect(hasUnsavedEdits({}, { avatar_action: 'reset' }, {})).toBe(true);
    expect(hasUnsavedEdits({}, { avatar_action: null }, {})).toBe(false);
  });
});

describe('withStarterDraft', () => {
  it('adds the text on the free line while there is room for it', () => {
    const line = (conversation_starter_draft: string, conversation_starters: string[] = []) =>
      withStarterDraft({ conversation_starter_draft, conversation_starters });
    expect(line(' Hi ', ['Hi'])).toEqual(['Hi', 'Hi']);
    expect(line('   ')).toBeNull();
    expect(line('Hi', ['One', 'Two', 'Three', 'Four'])).toBeNull();
  });
});
