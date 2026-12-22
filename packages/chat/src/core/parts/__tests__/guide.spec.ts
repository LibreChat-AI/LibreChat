import { ARTIFACT_GUIDE, CREATE_ARTIFACT, ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import { withoutQuietGuide } from '../guide';

const call = (name: string, output?: string, extra: object = {}): StoredContentPart => ({
  type: ContentTypes.TOOL_CALL,
  tool_call: { id: `${name}-call`, name, args: '{}', output, type: 'tool_call', ...extra },
});
const text: StoredContentPart = { type: ContentTypes.TEXT, text: 'Here it is.' };

describe('withoutQuietGuide', () => {
  it('leaves out a guide call that worked, or is still running, and keeps every other index', () => {
    const made = call(CREATE_ARTIFACT, '{"artifact_id":"a","version":1}');
    for (const guide of [call(ARTIFACT_GUIDE, '# How to write artifacts'), call(ARTIFACT_GUIDE)]) {
      const shown = withoutQuietGuide([guide, made, text]);
      expect(shown).toHaveLength(3);
      expect(Object.keys(shown ?? [])).toEqual(['1', '2']);
      expect(shown?.[1]).toBe(made);
      expect(shown?.[2]).toBe(text);
    }
  });

  it('shows a guide call that failed or was stopped', () => {
    const failed = call(ARTIFACT_GUIDE, 'Error processing tool artifact_guide: unavailable');
    const stopped = call(ARTIFACT_GUIDE, undefined, { runStepStatus: 'cancelled' });
    for (const guide of [failed, stopped]) {
      const content = [guide, text];
      expect(withoutQuietGuide(content)).toBe(content);
    }
  });

  it('gives back the same content when there is nothing to leave out', () => {
    const content = [call(CREATE_ARTIFACT, '{}'), text];
    expect(withoutQuietGuide(content)).toBe(content);
    expect(withoutQuietGuide(undefined)).toBeUndefined();
  });
});

it('shows a guide call that the run closed as failed, whatever its output says', () => {
  const content = [call(ARTIFACT_GUIDE, '', { runStepStatus: 'failed' })];
  expect(withoutQuietGuide(content)).toBe(content);
});
