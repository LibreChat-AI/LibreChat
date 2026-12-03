import type { NavLink } from '~/common';
import { toPanelLinks, toWorkspaceLinks } from '../workspaceLinks';

const section = {
  id: 'prompts',
  title: 'com_ui_prompts',
  Component: () => null,
} as unknown as NavLink;
const action = {
  id: 'insights',
  title: 'com_insights_navigation',
  onClick: jest.fn(),
} as unknown as NavLink;

function build(guard: ((go: () => void) => void) | null) {
  const navigate = jest.fn();
  const [prompts, insights] = toWorkspaceLinks([section, action], {
    guard,
    pathname: '/workspace/schedules',
    search: '?schedule=s1',
    navigate,
    section: (link) => link,
  });
  return { prompts, insights, navigate };
}

describe('toWorkspaceLinks', () => {
  beforeEach(() => {
    (action.onClick as jest.Mock).mockClear();
  });

  it('runs a section or an action at once when nothing is unsaved', () => {
    const { prompts, insights, navigate } = build(null);
    prompts.onClick?.();
    insights.onClick?.();
    expect(navigate).toHaveBeenCalledWith('/workspace/prompts');
    expect(action.onClick).toHaveBeenCalledTimes(1);
  });

  it('asks the open editor first before an action link such as Insights leaves it', () => {
    const asked: Array<() => void> = [];
    const { insights } = build((go) => asked.push(go));
    insights.onClick?.();
    expect(action.onClick).not.toHaveBeenCalled();
    asked[0]();
    expect(action.onClick).toHaveBeenCalledTimes(1);
  });
});

describe('toPanelLinks', () => {
  const navigating = { ...action, navigates: true, onClick: jest.fn() } as unknown as NavLink;
  const hide = {
    id: 'hide-panel',
    title: 'com_sidepanel_hide_panel',
    onClick: jest.fn(),
  } as unknown as NavLink;

  beforeEach(() => {
    (navigating.onClick as jest.Mock).mockClear();
    (hide.onClick as jest.Mock).mockClear();
  });

  it('leaves every link alone when nothing is unsaved', () => {
    const links = [section, navigating];
    expect(toPanelLinks(links, null)).toBe(links);
  });

  it('asks the open editor first before an action that opens a page', () => {
    const asked: Array<() => void> = [];
    const [, link] = toPanelLinks([section, navigating], (go) => asked.push(go));
    link.onClick?.();
    expect(navigating.onClick).not.toHaveBeenCalled();
    asked[0]();
    expect(navigating.onClick).toHaveBeenCalledTimes(1);
  });

  it('does not ask for a panel or for an action that stays on the page', () => {
    const asked: Array<() => void> = [];
    const [panel, close] = toPanelLinks([section, hide], (go) => asked.push(go));
    expect(panel).toBe(section);
    close.onClick?.();
    expect(hide.onClick).toHaveBeenCalledTimes(1);
    expect(asked).toHaveLength(0);
  });
});
