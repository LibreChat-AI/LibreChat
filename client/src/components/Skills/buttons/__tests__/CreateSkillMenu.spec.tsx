import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import CreateSkillMenu from '../CreateSkillMenu';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

let mockConfig: { interface?: { skills?: { githubImport: boolean } } } | undefined;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockConfig }),
}));

jest.mock('../../dialogs/GitHubSkillDialog', () => () => null);

jest.mock('../../dialogs', () => ({
  UploadSkillDialog: () => null,
}));

describe('CreateSkillMenu', () => {
  it('portals the menu outside the sidebar container and tracks open state on the trigger', async () => {
    const { container } = render(
      <MemoryRouter>
        <div data-testid="sidebar-clip" className="overflow-hidden">
          <CreateSkillMenu />
        </div>
      </MemoryRouter>,
    );

    const trigger = screen.getByRole('button', { name: 'com_ui_create_skill' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveClass('popup-open:bg-surface-hover');

    fireEvent.click(trigger);

    const menu = await screen.findByRole('menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(container.contains(menu)).toBe(false);
    expect(document.body.contains(menu)).toBe(true);
    expect(screen.getByRole('menuitem', { name: 'com_ui_skill_new' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'com_ui_skill_upload' })).toBeInTheDocument();

    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it.each([
    ['offers GitHub installs when left unconfigured', {}, true],
    ['hides them when turned off', { interface: { skills: { githubImport: false } } }, false],
    ['hides them until the config arrives', undefined, false],
  ])('%s', async (_name, config, offered) => {
    mockConfig = config;
    render(
      <MemoryRouter>
        <CreateSkillMenu />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_create_skill' }));
    await screen.findByRole('menu');
    expect(screen.queryByRole('menuitem', { name: 'com_ui_skill_github' }) != null).toBe(offered);
  });
});
