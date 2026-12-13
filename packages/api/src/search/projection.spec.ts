import { destinationPolicyVersion } from 'librechat-data-provider';
import type { DestinationEvidence } from 'librechat-data-provider';
import type { SearchCandidate } from './projection';
import { projectSearchCandidate, searchDestination } from './projection';

const owner = { tenantId: 'tenant-a', userId: 'owner' };
const candidate: SearchCandidate = {
  ...owner,
  conversationId: 'conversation',
  messageId: 'message',
  revision: 'current',
  source: 'user_message',
  text: 'approved canonical text',
  expiresAt: 200,
};
const evidence: DestinationEvidence = {
  ...searchDestination(candidate),
  version: destinationPolicyVersion,
  proof: 'redacted',
};

it('emits only the authorized projection, never extra source fields or evidence', () => {
  const stored = {
    ...candidate,
    privateText: 'owner original',
    content: ['uninspected tool text'],
  };
  expect(projectSearchCandidate(owner, stored, evidence, 100)).toEqual({
    ...owner,
    conversationId: 'conversation',
    messageId: 'message',
    revision: 'current',
    text: 'approved canonical text',
    expiresAt: 200,
    writeId: evidence.binding.writeId,
  });
});

it('withholds absent, audit-only or display-prefix evidence and expired rows', () => {
  expect(projectSearchCandidate(owner, candidate, undefined, 100)).toBeUndefined();
  expect(
    projectSearchCandidate(owner, candidate, { ...evidence, proof: 'audit_only' }, 100),
  ).toBeUndefined();
  expect(
    projectSearchCandidate(owner, candidate, { ...evidence, payload: 'approved_prefix' }, 100),
  ).toBeUndefined();
  expect(projectSearchCandidate(owner, candidate, evidence, 200)).toBeUndefined();
});

it('binds every retry to current content, scope, revision and expiry', () => {
  for (const row of [
    { ...candidate, tenantId: 'tenant-b' },
    { ...candidate, userId: 'different-owner' },
    { ...candidate, revision: 'edited' },
    { ...candidate, text: 'changed content' },
    { ...candidate, expiresAt: 150 },
  ]) {
    expect(projectSearchCandidate(owner, row, evidence, 100)).toBeUndefined();
  }
  expect(
    projectSearchCandidate({ ...owner, tenantId: 'tenant-b' }, candidate, evidence, 100),
  ).toBeUndefined();
  const edited = { ...candidate, revision: 'edited', expiresAt: 150 };
  expect(
    projectSearchCandidate(owner, edited, { ...evidence, ...searchDestination(edited) }, 100),
  ).toMatchObject({ revision: 'edited', expiresAt: 150 });
});
