/**
 * @jest-environment jsdom
 */
import * as Ariakit from '@ariakit/react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { initEnglish } from '../../../__fixtures__/i18n';
import Feedback from '../Feedback';

beforeAll(initEnglish);

/** The rows live in the message menu: each opens its tags in a panel beside it. */
function InMenu({ children }: { children: ReactNode }) {
  const store = Ariakit.useMenuStore({ defaultOpen: true });
  return (
    <Ariakit.MenuProvider store={store}>
      <Ariakit.Menu aria-label="More options" portal={false}>
        {children}
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
}

describe('Feedback', () => {
  const handleFeedback = jest.fn();

  beforeEach(() => handleFeedback.mockReset());

  it.each([
    ['Love this', 'thumbsUp', 'Accurate and Reliable', 'accurate_reliable'],
    ['Needs improvement', 'thumbsDown', "Didn't match my request", 'not_matched'],
  ])('sends the tag picked in the %s panel', async (row, rating, tag, key) => {
    render(
      <InMenu>
        <Feedback handleFeedback={handleFeedback} />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: row }));
    const panel = await screen.findByRole('menu', { name: row });
    fireEvent.click(await within(panel).findByRole('menuitem', { name: tag }));

    expect(handleFeedback).toHaveBeenCalledWith({
      feedback: { rating, tag: expect.objectContaining({ key }) },
    });
  });

  it('asks for a comment when the "other" tag is picked', async () => {
    render(
      <InMenu>
        <Feedback handleFeedback={handleFeedback} />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Needs improvement' }));
    const panel = await screen.findByRole('menu', { name: 'Needs improvement' });
    fireEvent.click(await within(panel).findByRole('menuitem', { name: 'Other issue' }));

    expect(
      await screen.findByRole('dialog', { name: 'Provide additional feedback' }),
    ).toBeVisible();
  });

  it('shows a saved rating as one checked row instead of a panel', () => {
    render(
      <InMenu>
        <Feedback
          handleFeedback={handleFeedback}
          feedback={{ rating: 'thumbsUp', tag: undefined } as never}
        />
      </InMenu>,
    );

    expect(screen.getByRole('menuitemcheckbox', { name: 'Love this' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.queryByRole('menuitem', { name: 'Needs improvement' })).toBeNull();
  });

  it('draws the rating panel and its rows with the shared menu classes', async () => {
    render(
      <InMenu>
        <Feedback handleFeedback={handleFeedback} />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Needs improvement' }));
    const panel = await screen.findByRole('menu', { name: 'Needs improvement' });
    expect(panel).toHaveClass('popover-ui', 'pointer-events-auto');
    expect(panel).not.toHaveClass('rounded-theme-popover');

    const option = await within(panel).findByRole('menuitem', { name: "Didn't match my request" });
    expect(option).toHaveClass('rounded-lg');
    expect(option).not.toHaveClass('rounded-theme-control');
  });
});
