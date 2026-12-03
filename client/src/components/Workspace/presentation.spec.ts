import { resolveSidebarPresentation } from '~/store/sidebarPresentation';
import { workspacePanel } from './presentation';

describe('workspace presentation', () => {
  it.each(['panel', 'workspace'] as const)(
    'enforces configured %s over the browser preference',
    (configured) => {
      expect(resolveSidebarPresentation('panel', configured)).toBe(configured);
      expect(resolveSidebarPresentation('workspace', configured)).toBe(configured);
    },
  );
  it('defaults to panels and preserves a browser choice when config is omitted', () => {
    expect(resolveSidebarPresentation('panel')).toBe('panel');
    expect(resolveSidebarPresentation('workspace')).toBe('workspace');
  });
  it.each([
    ['/workspace/conversations', 'conversations'],
    ['/workspace/mcp-builder', 'mcp-builder'],
    ['/workspace/agents/', 'agents'],
    ['/skills/abc/edit', 'skills'],
    ['/prompts/abc', 'prompts'],
    ['/c/new', undefined],
    ['/workspace/agents/invalid', undefined],
    ['/skills-other', undefined],
  ])('selects the matching section for %s', (pathname, expected) => {
    expect(workspacePanel(pathname)).toBe(expected);
  });
});
