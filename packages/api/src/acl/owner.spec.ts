import express from 'express';
import request from 'supertest';
import { AccessRoleIds, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { FixedOwner } from './owner';
import { createSharedLinkOwnerGuard, findOwnerRefusal } from './owner';

const owner = '64b7f0c2a1b2c3d4e5f60abc';
const other = '64b7f0c2a1b2c3d4e5f60def';

/** Stands in for principal resolution, which gives an entry without an id the id of its user. */
function app() {
  const guard = createSharedLinkOwnerGuard({
    findSharedLinkById: async () => ({ user: owner }),
  });
  const server = express();
  server.use(express.json());
  server.put('/:resourceType/:resourceId', guard, (req, res) => {
    const updated = (req.body.updated ?? []).map((entry: { id?: string }) => ({
      ...entry,
      id: entry.id ?? owner,
    }));
    const refusal = findOwnerRefusal((req as { fixedOwner?: FixedOwner }).fixedOwner, updated);
    res.status(refusal ? 400 : 200).json(refusal ?? {});
  });
  return server;
}

const put = (body: object) => request(app()).put(`/${ResourceType.SHARED_LINK}/link`).send(body);

const viewer = { type: PrincipalType.USER, accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER };

describe('shared link owner check', () => {
  it.each([
    ['an id in capitals', { updated: [{ ...viewer, id: owner.toUpperCase() }] }],
    ['a removal with an id in capitals', { removed: [{ ...viewer, id: owner.toUpperCase() }] }],
    ['an entry without an id', { updated: [{ ...viewer, source: 'entra' }] }],
  ])('refuses %s that names the owner', async (_name, body) => {
    const res = await put(body);

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Shared link owner permissions cannot be changed');
  });

  it('allows an entry that names somebody else', async () => {
    const res = await put({ updated: [{ ...viewer, id: other }] });

    expect(res.status).toBe(200);
  });
});
