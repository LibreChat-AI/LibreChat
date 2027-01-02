import { parseRepository } from '../repositories';

describe('parseRepository', () => {
  it.each<[string, string | null]>([
    ['owner/name', 'owner/name'],
    ['owner/*', 'owner/*'],
    ['12345', '12345'],
    ['my.org/my_repo-1.2', 'my.org/my_repo-1.2'],
    ['https://github.com/owner/name', 'owner/name'],
    ['https://www.github.com/owner/name/', 'owner/name'],
    ['https://github.com/owner/name.git/', 'owner/name'],
    ['https://github.com/owner/name/pull/123', 'owner/name'],
    ['https://acme.ghe.com/owner/name/blob/main/README.md', 'owner/name'],
    ['git@github.com:owner/name.git', 'owner/name'],
    ['git@www.github.com:owner/name.git', 'owner/name'],
    ['git@acme.ghe.com:owner/name.git', 'owner/name'],
    ['', null],
    ['just-a-word', null],
    ['owner/', null],
    ['/name', null],
    ['owner//name', null],
    ['owner/.', null],
    ['owner/..', null],
    ['../name', null],
    ['*', null],
    ['*/name', null],
    ['group/sub/project', null],
    ['https://github.com/owner', null],
    ['https://github.com/owner/*', null],
    ['https://gitlab.com/owner/name', null],
    ['https://example.com/owner/name', null],
    ['http://github.com/owner/name', null],
    ['git@gitlab.com:owner/name.git', null],
    ['git@github.com:group/sub/project.git', null],
    ['ssh://git@github.com/owner/name.git', null],
  ])('parses %s as %s', (input, expected) => {
    expect(parseRepository(input)).toBe(expected);
  });
});
