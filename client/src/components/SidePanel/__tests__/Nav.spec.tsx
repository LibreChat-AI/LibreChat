import { lazy, useContext } from 'react';
import { EModelEndpoint } from 'librechat-data-provider';
import { act, render, screen } from '@testing-library/react';
import type { NavLink } from '~/common';
import { PanelShownContext } from '~/Providers/ActivePanelContext';
import { useActivePanel } from '~/Providers';
import Nav from '../Nav';

jest.mock('~/Providers', () => ({
  useActivePanel: jest.fn(),
  resolveActivePanel: (active: string) => active,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const link = (id: string): NavLink =>
  ({
    id,
    title: 'com_sidepanel_agent_builder',
    icon: () => null,
    Component: () => <div data-testid={id} />,
  }) as NavLink;

function Shown({ onRender }: { onRender: (shown: boolean) => void }) {
  onRender(useContext(PanelShownContext));
  return null;
}

describe('Nav', () => {
  it.each([EModelEndpoint.agents, 'prompts'])(
    'keeps the %s panel layout stable while its lazy content loads',
    async (active) => {
      let resolvePanel!: (module: { default: () => JSX.Element }) => void;
      const LazyPanel = lazy(
        () =>
          new Promise<{ default: () => JSX.Element }>((resolve) => {
            resolvePanel = resolve;
          }),
      );
      jest.mocked(useActivePanel).mockReturnValue({ active } as never);
      const { container } = render(<Nav links={[{ ...link(active), Component: LazyPanel }]} />);

      expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
      expect(container.firstElementChild?.classList.contains('scrollbar-gutter-stable')).toBe(
        active === EModelEndpoint.agents,
      );

      await act(async () => {
        resolvePanel({ default: () => <div data-testid="loaded-panel" /> });
      });

      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(screen.getByTestId('loaded-panel')).toBeInTheDocument();
      expect(container.firstElementChild?.classList.contains('scrollbar-gutter-stable')).toBe(
        active === EModelEndpoint.agents,
      );
    },
  );

  it('does not render the panel again when the sidebar folds or opens', () => {
    const drawn = jest.fn();
    const shown: boolean[] = [];
    const Panel = () => {
      drawn();
      return <Shown onRender={(value) => shown.push(value)} />;
    };
    const links = [{ ...link(EModelEndpoint.agents), Component: Panel }];
    jest.mocked(useActivePanel).mockReturnValue({ active: EModelEndpoint.agents } as never);
    const { rerender } = render(<Nav links={links} expanded />);
    expect(drawn).toHaveBeenCalledTimes(1);

    rerender(<Nav links={links} expanded={false} />);
    rerender(<Nav links={links} expanded />);

    expect(drawn).toHaveBeenCalledTimes(1);
    /* What asks whether the panel is shown still hears of it. */
    expect(shown).toEqual([true, false, true]);
  });
});
