import type { DiscordRegistration } from 'librechat-data-provider';
import { desired, fingerprint, manifestVersion, planCommand } from './manifest';

const command = { ...desired('link'), id: '100', application_id: '123' };
const initial: DiscordRegistration = {
  token: 'test',
  revision: 'original',
  version: manifestVersion,
  status: { state: 'pending' },
  owned: { link: { id: command.id, definition: fingerprint(command) } },
  intents: {},
};

it('updates an owned definition only when it still matches the recorded version', () => {
  const prior = { ...command, description: 'Earlier manifest' };
  const state = { ...initial, owned: { link: { id: prior.id, definition: fingerprint(prior) } } };
  expect(planCommand('link', '123', [prior], state, 10)).toEqual({
    action: 'update',
    id: prior.id,
  });
  expect(
    planCommand('link', '123', [{ ...prior, description: 'Changed in Portal' }], state, 10),
  ).toEqual({ action: 'conflict' });
  expect(planCommand('link', '123', [{ ...prior, name: 'renamed' }], state, 10)).toEqual({
    action: 'conflict',
  });
});

it('limits recovery of a replaced ID to an exact definition and a live matching intent', () => {
  const replacement = { ...command, id: '200' };
  const intent = {
    oldId: '100',
    revision: initial.revision,
    version: manifestVersion,
    expiresAt: 20,
  };
  const state = { ...initial, intents: { link: intent } };
  expect(planCommand('link', '123', [replacement], state, 19)).toMatchObject({
    action: 'adopt',
    command: { id: '200' },
  });
  for (const invalid of [
    { ...intent, oldId: '1' },
    { ...intent, revision: 'new' },
    { ...intent, version: 100 },
    { ...intent, expiresAt: 19 },
  ]) {
    expect(
      planCommand('link', '123', [replacement], { ...initial, intents: { link: invalid } }, 19),
    ).toEqual({ action: 'conflict' });
  }
  expect(planCommand('link', '123', [replacement], initial, 19)).toEqual({ action: 'conflict' });
  expect(
    planCommand('link', '123', [{ ...replacement, options: [{ name: 'ask' }] }], state, 19),
  ).toEqual({ action: 'conflict' });
});
