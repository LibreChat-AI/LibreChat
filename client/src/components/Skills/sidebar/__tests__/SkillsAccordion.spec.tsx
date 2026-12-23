import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import SkillsAccordion from '../SkillsAccordion';

let mockWorkspace = true;
let mockCanCreate = true;

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { role: 'user' } }),
  useHasAccess: () => mockCanCreate,
}));
jest.mock('~/components/Workspace/presentation', () => ({ useWorkspace: () => mockWorkspace }));
jest.mock('~/components/Skills/page/Page', () => ({
  __esModule: true,
  default: ({ skillId }: { skillId: string }) => <div data-testid="page">{skillId}</div>,
}));
jest.mock('../SkillsSidePanel', () => ({
  __esModule: true,
  default: () => <div data-testid="list" />,
}));
jest.mock('~/components/Skills/buttons', () => ({ AdminSettings: () => null }));
jest.mock('~/components/ui', () => ({ PanelFooter: () => null }));

const mount = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <SkillsAccordion />
    </MemoryRouter>,
  );

describe('workspace ?skill= routing', () => {
  beforeEach(() => {
    mockWorkspace = true;
    mockCanCreate = true;
  });

  it('shows the list without a skill param', () => {
    mount('/workspace/skills');
    expect(screen.getByTestId('list')).toBeInTheDocument();
  });

  it('opens a skill in the section for ?skill=<id>', () => {
    mount('/workspace/skills?skill=abc');
    expect(screen.getByTestId('page')).toHaveTextContent('abc');
    expect(screen.queryByTestId('list')).not.toBeInTheDocument();
  });

  it('opens the empty page for ?skill=new when the person may create', () => {
    mount('/workspace/skills?skill=new');
    expect(screen.getByTestId('page')).toHaveTextContent('new');
  });

  it('keeps the list for ?skill=new without create access', () => {
    mockCanCreate = false;
    mount('/workspace/skills?skill=new');
    expect(screen.getByTestId('list')).toBeInTheDocument();
  });

  it('ignores the param beside the sidebar, where the route owns the skill', () => {
    mockWorkspace = false;
    mount('/skills?skill=abc');
    expect(screen.getByTestId('list')).toBeInTheDocument();
  });
});
