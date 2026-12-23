import { exhibitsConfigSchema } from 'librechat-data-provider';
import { explainConflict, findConflict, isAllowed, kindOf, ownerOf } from './rules';

const settings = (mcp: object) => exhibitsConfigSchema.parse({ live: { mcp } }).live.mcp;

describe('whose server it is', () => {
  const isOnlyOf = jest.fn(async () => true);
  beforeEach(() => isOnlyOf.mockClear());

  it('is the deployment’s when a user did not make it', async () => {
    for (const source of ['yaml', 'config', 'plugin'] as const) {
      expect(await ownerOf({ source, dbId: 'a' }, 'ana', isOnlyOf)).toBe('deployment');
    }
    expect(isOnlyOf).not.toHaveBeenCalled();
  });

  it('is the viewer’s only while nobody else can change it', async () => {
    const own = { source: 'user', dbId: 'a', author: 'ana' } as const;
    expect(await ownerOf(own, 'ana', isOnlyOf)).toBe('viewer');
    expect(isOnlyOf).toHaveBeenCalledWith('a', 'ana');
    expect(await ownerOf({ ...own, source: undefined }, 'ana', async () => false)).toBe('other');
    expect(await ownerOf({ ...own, dbId: undefined }, 'ana', isOnlyOf)).toBe('other');
  });

  it('is not the viewer’s when somebody else has made it, even if only they can change it now', async () => {
    const given = { source: 'user', dbId: 'a', author: 'bob' } as const;
    expect(await ownerOf(given, 'ana', isOnlyOf)).toBe('other');
    expect(await ownerOf({ ...given, author: undefined }, 'ana', isOnlyOf)).toBe('other');
  });
});

describe('what a tool does', () => {
  it('takes the word of a server that says that it only reads', () => {
    expect(kindOf({ readOnly: true }, false)).toBe('reads');
    expect(kindOf({ readOnly: true, destructive: false }, false)).toBe('reads');
  });

  it('asks about each tool of a server that says nothing at all', () => {
    expect(kindOf(undefined, true)).toBe('silent');
    expect(kindOf({}, true)).toBe('silent');
  });

  it('refuses the rest', () => {
    expect(kindOf({ readOnly: false }, false)).toBeNull();
    expect(kindOf({ readOnly: true, destructive: true }, false)).toBeNull();
    expect(kindOf({ destructive: false }, false)).toBeNull();
    expect(kindOf(undefined, false)).toBeNull();
  });
});

describe('the settings', () => {
  it('leave the choice to the person when there is no list', () => {
    for (const owner of ['deployment', 'viewer', 'other'] as const) {
      expect(isAllowed(settings({}), owner, 'crm', 'find')).toBe(true);
    }
  });

  it('allow only the named tools of the deployment when there is one', () => {
    const rules = settings({ allow: { crm: { tools: ['find'] } } });
    expect(isAllowed(rules, 'deployment', 'crm', 'find')).toBe(true);
    expect(isAllowed(rules, 'deployment', 'crm', 'export')).toBe(false);
    expect(isAllowed(rules, 'deployment', 'hr', 'find')).toBe(false);
    expect(isAllowed(rules, 'viewer', 'crm', 'find')).toBe(false);
    expect(isAllowed(settings({ allow: {} }), 'deployment', 'crm', 'find')).toBe(false);
    expect(isAllowed(rules, 'deployment', 'constructor', 'find')).toBe(false);
  });

  it('leave out what they name, also when it is allowed', () => {
    const allow = { crm: { tools: ['find', 'export'] }, hr: { tools: ['find'] } };
    const rules = settings({ allow, exclude: { hr: true, crm: { tools: ['export'] } } });
    expect(isAllowed(rules, 'deployment', 'crm', 'find')).toBe(true);
    expect(isAllowed(rules, 'deployment', 'crm', 'export')).toBe(false);
    expect(isAllowed(rules, 'deployment', 'hr', 'find')).toBe(false);
    expect(isAllowed(settings({ exclude: { crm: true } }), 'other', 'crm', 'find')).toBe(false);
  });
});

describe('a server that somebody else can change', () => {
  it('is alone on its page', () => {
    expect(findConflict(new Map([['crm', 'other']]))).toEqual([]);
    expect(
      findConflict(
        new Map([
          ['crm', 'deployment'],
          ['mine', 'viewer'],
        ]),
      ),
    ).toEqual([]);
    expect(
      findConflict(
        new Map([
          ['tickets', 'other'],
          ['crm', 'deployment'],
        ]),
      ),
    ).toEqual(['tickets']);
  });

  it('is named to the author, with what to do', () => {
    const one = explainConflict(
      new Map([
        ['tickets', 'other'],
        ['crm', 'viewer'],
      ]),
    );
    expect(one).toMatch(/^"tickets" is shared by a user\. .*Ask an admin to add the server/);
    const two = explainConflict(
      new Map([
        ['tickets', 'other'],
        ['crm', 'other'],
      ]),
    );
    expect(two).toMatch(/^"tickets", "crm" are shared by users\. /);
    expect(explainConflict(new Map([['tickets', 'other']]))).toBeNull();
  });
});
