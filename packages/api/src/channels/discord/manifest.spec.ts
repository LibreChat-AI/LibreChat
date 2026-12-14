import type { DiscordRegistration } from 'librechat-data-provider';
import {
  desired,
  fingerprint,
  manifestVersion,
  planCommand,
  remoteCommands,
  verifiedCommand,
} from './manifest';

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

it('normalizes nullable Discord v10 fields across real-shaped command listings without weakening drift checks', () => {
  const listing = [
    {
      id: '100',
      application_id: '123',
      version: '1000000000000000001',
      default_member_permissions: null,
      type: 1,
      name: 'link',
      name_localizations: null,
      description: 'Connect your LibreChat account to this channel',
      description_localizations: {},
      dm_permission: false,
      contexts: [0],
      integration_types: [0],
      nsfw: null,
      options: null,
      default_permission: null,
    },
    {
      id: '999',
      application_id: '123',
      version: '1000000000000000002',
      default_member_permissions: null,
      type: 3,
      name: 'Summarize Message',
      name_localizations: null,
      description: '',
      description_localizations: null,
      dm_permission: true,
      contexts: null,
      integration_types: null,
      nsfw: null,
      options: null,
      default_permission: null,
      handler: 1,
    },
  ];
  const parsed = remoteCommands.parse(listing);
  expect(parsed).toHaveLength(2);
  expect(parsed[0]).toMatchObject({
    id: '100',
    application_id: '123',
    default_permission: true,
    nsfw: false,
    options: [],
    name_localizations: null,
    description_localizations: null,
  });
  expect(verifiedCommand(listing[0], 'link', '123')).toEqual({
    id: '100',
    definition: fingerprint(desired('link')),
  });
  expect(planCommand('link', '123', parsed, initial, 10)).toEqual({
    action: 'adopt',
    command: { id: '100', definition: fingerprint(desired('link')) },
  });
  expect(
    planCommand(
      'link',
      '123',
      remoteCommands.parse([{ ...listing[0], default_permission: false }]),
      initial,
      10,
    ),
  ).toEqual({ action: 'conflict' });
  expect(
    planCommand('link', '123', remoteCommands.parse([{ ...listing[0], nsfw: true }]), initial, 10),
  ).toEqual({ action: 'conflict' });
});

it('adds ask to the prior manifest and keeps both owned command IDs', () => {
  const commands = [command, { ...desired('status'), id: '101', application_id: '123' }];
  const prior = {
    ...initial,
    version: 1,
    owned: { ...initial.owned, status: { id: '101', definition: fingerprint(commands[1]) } },
  };
  for (const name of ['link', 'status'] as const) {
    expect(planCommand(name, '123', commands, prior, 10)).toMatchObject({
      action: 'adopt',
      command: { id: prior.owned[name]?.id },
    });
  }
  expect(planCommand('ask', '123', commands, prior, 10)).toEqual({ action: 'missing' });
  expect(desired('ask').options).toMatchObject([
    { name: 'prompt', type: 3, required: true },
    { name: 'public', type: 5 },
  ]);
});

it('matches provider option order and explicit default flags without adopting modified options', () => {
  const desiredAsk = desired('ask');
  const ask = {
    ...desiredAsk,
    application_id: '123',
    id: '102',
    options: [
      { description: 'What would you like to ask?', name: 'prompt', required: true, type: 3 },
      {
        autocomplete: false,
        required: false,
        type: 5,
        name: 'public',
        description: 'Show the answer in this channel',
      },
    ],
  };
  expect(planCommand('ask', '123', [ask], initial, 10)).toMatchObject({ action: 'adopt' });
  expect(
    planCommand(
      'ask',
      '123',
      [{ ...ask, options: [{ ...ask.options[0], choices: [] }] }],
      initial,
      10,
    ),
  ).toEqual({ action: 'conflict' });
});
