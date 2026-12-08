import { unknownArguments, unknownArgumentsMessage } from './arguments';

describe('unknownArguments', () => {
  const allowed = new Set(['path', 'content']);

  it('names keys outside the allowed set in call order', () => {
    expect(unknownArguments({ path: 'a', worktree: 'b', mode: 'c' }, allowed)).toEqual([
      'worktree',
      'mode',
    ]);
  });

  it('accepts the keys the host adds to every call', () => {
    expect(unknownArguments({ path: 'a', intent: 'x', run_in_background: true }, allowed)).toEqual(
      [],
    );
  });

  it.each([undefined, null, 'path', ['path']])('leaves non-object arguments alone (%p)', (args) => {
    expect(unknownArguments(args, allowed)).toEqual([]);
  });
});

describe('unknownArgumentsMessage', () => {
  it('adds the routing hint only for worktree', () => {
    expect(unknownArgumentsMessage('read_file', ['offset'])).toBe(
      'read_file does not accept the argument "offset", so nothing was run. Remove it and retry.',
    );
    expect(unknownArgumentsMessage('edit_file', ['worktree', 'branch'])).toBe(
      'edit_file does not accept the arguments "worktree", "branch", so nothing was run. Remove them and retry. To target a linked worktree, use a path under workspace/.worktrees/<name>/ for file tools, or cwd for bash_tool.',
    );
  });
});
