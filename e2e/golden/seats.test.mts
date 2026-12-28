import test from 'node:test';
import assert from 'node:assert/strict';
import { seats } from './seats.mts';

/** What each of the first rounds gives the side `before`. */
const rounds = Array.from({ length: 20 }, (_, round) => {
  const { first, lead, places } = seats(round);
  return { first: first === 'before', lead: lead === 'before', place: places.before === 'a' };
});
const KEYS = ['first', 'lead', 'place'] as const;

test('each side starts first, leads and sits in each folder in half of the rounds', () => {
  for (const key of KEYS) assert.equal(rounds.filter((round) => round[key]).length, 10, key);
});

test('no two of the three go together', () => {
  for (const [one, other] of [
    ['first', 'lead'],
    ['first', 'place'],
    ['lead', 'place'],
  ] as const)
    assert.equal(rounds.filter((round) => round[one] === round[other]).length, 10, one + other);
});

test('the two sides never share a folder', () => {
  for (let round = 0; round < 4; round++) {
    const { before, after } = seats(round).places;
    assert.notEqual(before, after);
  }
});
