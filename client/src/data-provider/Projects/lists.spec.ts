import type { ProjectListResponse, TChatProject } from 'librechat-data-provider';
import { listedProjects, projectRights } from './lists';

const project = (_id: string, fields: Partial<TChatProject> = {}): TChatProject => ({
  _id,
  name: _id,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...fields,
});
const pages = (...list: ProjectListResponse[]) => ({ pages: list, pageParams: [] });

describe('listedProjects', () => {
  it('puts the shared ones after every page of own ones, each once', () => {
    const shared = project('team', { owner: 'Olga' });
    const data = pages(
      { projects: [project('a'), project('b')], shared: [shared], nextCursor: 'more' },
      { projects: [project('b'), project('c')], nextCursor: null },
    );
    expect(listedProjects(data).map(({ _id }) => _id)).toEqual(['a', 'b', 'c', 'team']);
  });

  it('reads the list of a server from before sharing', () => {
    const data = pages({ projects: [project('a')], nextCursor: null });
    expect(listedProjects(data)).toHaveLength(1);
    expect(listedProjects(undefined)).toEqual([]);
  });
});

describe('projectRights', () => {
  it.each([
    ['the owner', { permissions: 15 }, [true, true, true]],
    ['an editor', { permissions: 3, owner: 'Olga' }, [true, false, false]],
    ['a viewer', { permissions: 1, owner: 'Olga' }, [false, false, false]],
    [
      'a viewer of a project without a name for its owner',
      { permissions: 1 },
      [false, false, false],
    ],
    ['a listed project of somebody else', { owner: 'Olga' }, [false, false, false]],
    ['the owner on an older server', {}, [true, false, true]],
  ])('for %s', (_label, fields, [canEdit, canShare, canDelete]) => {
    expect(projectRights(fields)).toEqual({ canEdit, canShare, canDelete });
  });
});
