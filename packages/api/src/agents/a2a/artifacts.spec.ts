import type { Artifact } from '@a2a-js/sdk';
import type { A2ASeenArtifact } from './artifacts';
import { ArtifactText } from './artifacts';
import { textPart } from './parts';

const limits = { maxArtifactBytes: 1000, maxFileBytes: 1000 };
const artifact = (text: string, artifactId = 'one'): Artifact => ({
  artifactId,
  name: '',
  description: '',
  parts: [textPart(text)],
  metadata: undefined,
  extensions: [],
});
const leg = (seen?: A2ASeenArtifact[]) => new ArtifactText(limits, false, seen);

/** Two legs of one task, with a question after each, that both added to the same artifact. */
function pauseTwice(): A2ASeenArtifact[] {
  const first = leg();
  first.apply(artifact('Checking. '), false, false);
  expect(first.take()).toBe('Checking. ');
  const second = leg(first.snapshot());
  second.apply(artifact('Found two. '), true, false);
  expect(second.take()).toBe('Found two. ');
  return second.snapshot();
}

describe('the text of an artifact over the pauses of its task', () => {
  it('adds only what is new when the whole text comes back', () => {
    const third = leg(pauseTwice());
    third.apply(artifact('Booked '), true, false);
    expect(third.take()).toBe('Booked ');
    third.apply(artifact('Checking. Found two. Booked for Tuesday.'), false, true);
    expect(third.take(true)).toBe('for Tuesday.');
    expect(third.revised).toBe(false);
  });

  it.each([
    ['what this leg added', 'Checking. Found two. Actually, booking failed.'],
    ['what an earlier leg showed', 'Actually, booking failed.'],
  ])('shows the whole text again when it contradicts %s', (_name, whole) => {
    const third = leg(pauseTwice());
    third.apply(artifact('Booked for Tuesday.'), true, false);
    third.take();
    third.apply(artifact(whole), false, false);
    expect(third.take(true)).toBe(`\n\n---\n\n${whole}`);
    expect(third.revised).toBe(true);
  });

  it('says nothing again when nothing changed', () => {
    const third = leg(pauseTwice());
    expect(third.take()).toBe('');
    third.apply(artifact('Checking. Found two. '), false, true);
    third.apply(artifact('Done.', 'two'), false, true);
    expect(third.take(true)).toBe('\n\nDone.');
    expect(third.revised).toBe(false);
  });

  it('does not wait again for an artifact that was finished before the pause', () => {
    const first = leg();
    first.apply(artifact('Summary.'), false, true);
    expect(first.take()).toBe('Summary.');
    const second = leg(first.snapshot());
    second.apply(artifact('Draft.', 'two'), false, true);
    expect(second.take()).toBe('\n\nDraft.');
  });

  it('shows a later artifact before a question, though an earlier one is not finished', () => {
    const only = leg();
    only.apply(artifact('Working on '), false, false);
    only.apply(artifact('Draft.', 'two'), false, false);
    expect(only.take()).toBe('Working on ');
    expect(only.take(true)).toBe('\n\nDraft.');
    only.apply(artifact('it.'), true, true);
    expect(only.take(true)).toBe('it.');
    expect(only.revised).toBe(false);
  });

  it('goes on after a text that was replaced before a pause', () => {
    const first = leg();
    first.apply(artifact('Send $100.'), false, false);
    expect(first.take()).toBe('Send $100.');
    first.apply(artifact('Send $1000.'), false, false);
    expect(first.take(true)).toBe('\n\n---\n\nSend $1000.');
    const second = leg(first.snapshot());
    second.apply(artifact('Send $1000. Sent.'), false, true);
    expect(second.take(true)).toBe(' Sent.');
    expect(second.revised).toBe(false);
  });
});
