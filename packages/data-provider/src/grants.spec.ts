import {
  skillItem,
  mcpToolItem,
  isGrantGroup,
  offeredItems,
  isUnclearGrantItem,
  createGrantItemReader,
} from './grants';

const id = '0123456789abcdef01234567';

describe('createGrantItemReader', () => {
  const read = createGrantItemReader(['bar', 'foo_mcp_bar', 'My Notes']);

  it('takes for a skill only an item that is one in full', () => {
    expect(read(skillItem(id))).toEqual({ kind: 'skill', id });
    expect(read('skills')).toEqual({ kind: 'skills' });
    expect(read('skills:delete_mcp_bar')).toEqual({
      kind: 'mcp',
      tool: 'skills:delete',
      server: 'bar',
    });
    expect(read(`skills:${id}_mcp_bar`)).toMatchObject({ kind: 'mcp', server: 'bar' });
    expect(read(`skills:${id}_action_mail.example`)).toEqual({ kind: 'other' });
    expect(read('skills:anything')).toEqual({ kind: 'other' });
  });

  it('finds the server by its whole name, the longest first, in either spelling', () => {
    expect(read('read_mcp_foo_mcp_bar')).toEqual({
      kind: 'mcp',
      tool: 'read',
      server: 'foo_mcp_bar',
    });
    expect(read('read_mcp_log_mcp_bar')).toEqual({
      kind: 'mcp',
      tool: 'read_mcp_log',
      server: 'bar',
    });
    expect(read('read_mcp_My_Notes')).toEqual({ kind: 'mcp', tool: 'read', server: 'My Notes' });
    // With no server to match, the last delimiter tells them apart.
    expect(createGrantItemReader()('read_mcp_notes')).toMatchObject({ server: 'notes' });
    // A tool whose own name looks like an action's is still on the server it ends with.
    expect(read('get_mcp_action_x_mcp_bar')).toMatchObject({ kind: 'mcp', server: 'bar' });
  });

  it('reads a whole server as the one it names, also when that is no longer known', () => {
    expect(read('sys__all__sys_mcp_My_Notes')).toEqual({ kind: 'server', server: 'My Notes' });
    const gone = createGrantItemReader(['bar'])('sys__all__sys_mcp_foo_mcp_bar');
    expect(gone).toEqual({ kind: 'server', server: 'foo_mcp_bar' });
    expect(isGrantGroup(gone)).toBe(true);
  });

  it('leaves built-in tools and actions as they are', () => {
    expect(read('web_search')).toEqual({ kind: 'other' });
    expect(read('send_action_mail.example')).toEqual({ kind: 'other' });
  });
});

describe('what an entry means where a grant names each tool', () => {
  /** Servers come and go. None of these sets may change what an entry stands for. */
  const reachable = [
    [],
    ['bar'],
    ['foo_mcp_bar', 'mcp_bar'],
    ['bar', 'foo_mcp_bar', 'mcp_bar', 'orders', 'old_mcp_orders', 'delete_mcp_bar'],
    ['server'],
    ['github_mcp_server'],
    ['server', 'github_mcp_server'],
  ];

  it.each([
    ['skills', { kind: 'skills' }],
    [skillItem(id), { kind: 'skill', id }],
    ['skills:delete_mcp_bar', { kind: 'mcp', tool: 'skills:delete', server: 'bar' }],
    [`skills:${id}_mcp_bar`, { kind: 'mcp', tool: `skills:${id}`, server: 'bar' }],
    ['read_mcp_bar', { kind: 'mcp', tool: 'read', server: 'bar' }],
    ['get_action_x_mcp_bar', { kind: 'mcp', tool: 'get_action_x', server: 'bar' }],
    ['sys__all__sys_mcp_bar', { kind: 'server', server: 'bar' }],
    ['sys__all__sys_mcp_old_mcp_orders', { kind: 'server', server: 'old_mcp_orders' }],
    ['send_action_mail.example', { kind: 'other' }],
    ['web_search', { kind: 'other' }],
    [
      mcpToolItem('github_mcp_server', 'read')!,
      { kind: 'mcp', tool: 'read', server: 'github_mcp_server' },
    ],
    [
      mcpToolItem('server', 'read_mcp_github')!,
      { kind: 'mcp', tool: 'read_mcp_github', server: 'server' },
    ],
    [
      mcpToolItem('my mcp: server', 'a_mcp_mcp_b%')!,
      { kind: 'mcp', tool: 'a_mcp_mcp_b%', server: 'my mcp: server' },
    ],
    ['mcp:server', { kind: 'other' }],
    ['mcp:ser%ver:read', { kind: 'other' }],
    ['mcp:a:b:c', { kind: 'other' }],
  ])('%s is the same whichever servers there are', (item, meaning) => {
    expect(isUnclearGrantItem(item)).toBe(false);
    for (const servers of reachable) expect(createGrantItemReader(servers)(item)).toEqual(meaning);
  });

  it.each([
    'read_mcp_foo_mcp_bar',
    'read_mcp_old_mcp_orders',
    'read_mcp_mcp_bar',
    'skills:delete_mcp_x_mcp_bar',
    'get_mcp_read_action_mail',
    'read_mcp_github_mcp_server',
  ])('%s is no entry by its key', (item) => {
    expect(isUnclearGrantItem(item)).toBe(true);
  });

  it('holds two names apart without the delimiter, for a reader that does not know the form', () => {
    for (const [server, tool] of [
      ['github_mcp_server', 'read'],
      ['mcp_mcp_mcp', '_mcp_mcp_'],
    ])
      expect(mcpToolItem(server, tool)).not.toContain('_mcp_');
    expect(mcpToolItem('s', 'x'.repeat(250))).toHaveLength(256);
    expect(mcpToolItem('s', 'x'.repeat(251))).toBeUndefined();
  });
});

describe('offeredItems', () => {
  const skills = ['a', 'b'].map((id) => skillItem(id.repeat(24)));

  it('asks for the single skills on offer where an agent asks for its skills', () => {
    const offered = ['web_search', ...skills];
    expect(offeredItems(['skills', 'web_search'], offered)).toEqual([...skills, 'web_search']);
    expect(offeredItems(['read_file'], offered)).toEqual(skills);
    expect(offeredItems(['read_file'], ['execute_code', ...skills])).toEqual(['execute_code']);
  });

  it('leaves what is not on offer, or is offered as a whole, as it was asked for', () => {
    expect(offeredItems(['skills', 'read_file', 'gone'], [])).toEqual([
      'skills',
      'read_file',
      'gone',
    ]);
    expect(offeredItems(['skills'], ['skills'])).toEqual(['skills']);
  });
});

it('asks for a whole server where its tools are only offered together', () => {
  const whole = 'sys__all__sys_mcp_github';
  expect(offeredItems(['read_mcp_github', 'read_mcp_other'], [whole])).toEqual([
    whole,
    'read_mcp_other',
  ]);
  expect(offeredItems(['read_mcp_github'], [whole, 'read_mcp_github'])).toEqual([
    'read_mcp_github',
  ]);
});

describe('a server whose name the keys of its tools cannot hold', () => {
  const raw = 'read_mcp_My Server';

  it('is found by the name its tools are called by', () => {
    expect(offeredItems(['read_mcp_My_Server'], [raw])).toEqual([raw]);
    expect(offeredItems(['read_mcp_My_Server'], ['sys__all__sys_mcp_My Server'])).toEqual([
      'sys__all__sys_mcp_My Server',
    ]);
    expect(offeredItems(['read_mcp_a_mcp_b_c'], ['read_mcp_a_mcp_b c'], ['a_mcp_b c'])).toEqual([
      'read_mcp_a_mcp_b c',
    ]);
    expect(offeredItems(['send_mcp_My_Server'], [raw])).toEqual(['send_mcp_My_Server']);
  });

  it('never stands for another one that has that name itself', () => {
    const servers = ['My Server', 'My_Server'];
    expect(offeredItems(['read_mcp_My_Server'], [raw], servers)).toEqual(['read_mcp_My_Server']);
  });
});
