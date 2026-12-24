import { resolveSidebarPresentation } from '~/store/sidebarPresentation';
import { isWorkspaceRoute, workspacePanel } from './presentation';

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
    ['/workspace/automations/activity', 'automations'],
    ['/workspace/projects/abc', 'projects'],
    ['/workspace/marketplace', undefined],
    ['/workspace/insights', 'insights'],
    ['/workspace/artifacts', 'artifacts'],
    ['/a/6931f0c2', 'artifacts'],
    ['/a', undefined],
    ['/agents', undefined],
    ['/c/new', undefined],
    ['/workspace/agents/invalid', undefined],
    ['/skills-other', undefined],
  ])('selects the matching section for %s', (pathname, expected) => {
    expect(workspacePanel(pathname)).toBe(expected);
  });

  it.each([
    ['/workspace/conversations', true],
    ['/workspace/agents/', true],
    ['/skills/abc/edit', false],
    ['/prompts/abc', false],
    ['/c/new', false],
    ['/workspace/agents/invalid', false],
    ['/workspace/projects', false],
    ['/workspace/insights', false],
    ['/workspace/artifacts', false],
    ['/workspace/marketplace', false],
  ])('identifies workspace-only routes for %s', (pathname, expected) => {
    expect(isWorkspaceRoute(pathname)).toBe(expected);
  });
});
