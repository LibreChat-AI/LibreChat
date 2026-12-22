/**
 * @jest-environment jsdom
 */
import * as Ariakit from '@ariakit/react';
import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TFeedback } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { initEnglish } from '../../../__fixtures__/i18n';
import Feedback from '../Feedback';

beforeAll(initEnglish);

/** The rows live in the message menu: each opens its tags in a panel beside it. */
function InMenu({ children }: { children: ReactNode }) {
  const store = Ariakit.useMenuStore({ defaultOpen: true });
  return (
    <Ariakit.MenuProvider store={store}>
      {/* jsdom counts focus moving into the portaled panel as leaving this menu, which closes it. */}
      <Ariakit.Menu aria-label="More options" portal={false} hideOnInteractOutside={false}>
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

    expect(handleFeedback).toHaveBeenCalledWith(
      expect.objectContaining({ feedback: { rating, tag: expect.objectContaining({ key }) } }),
    );
  });

  it('checks the stored reason of a rating loaded with its tag as a bare key', async () => {
    const stored = { rating: 'thumbsUp', tag: 'accurate_reliable' } as unknown as TFeedback;
    render(
      <InMenu>
        <Feedback handleFeedback={handleFeedback} feedback={stored} />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: /^Love this selected$/i }));
    const panel = await screen.findByRole('menu', { name: 'Love this' });
    expect(
      await within(panel).findByRole('menuitem', { name: /^Accurate and Reliable selected$/i }),
    ).toBeVisible();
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

    expect(await screen.findByRole('dialog', { name: 'Feedback' })).toBeVisible();
  });

  it('returns focus after dismissing the rated panel and after removing the rating', async () => {
    render(
      <InMenu>
        <Feedback handleFeedback={handleFeedback} />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Love this' }));
    const panel = await screen.findByRole('menu', { name: 'Love this' });
    fireEvent.click(await within(panel).findByRole('menuitem', { name: 'Accurate and Reliable' }));
    const rated = await screen.findByRole('menuitem', { name: /^Love this selected$/i });
    await waitFor(() => expect(rated).toHaveFocus());

    /** Ariakit only restores focus to visible triggers. jsdom has no layout. */
    jest
      .spyOn(rated, 'getClientRects')
      .mockReturnValue(Object.assign([new DOMRect(0, 0, 10, 10)], { item: () => null }));
    const user = userEvent.setup();
    await user.keyboard('{ArrowRight}');
    const remove = await screen.findByRole('menuitem', { name: 'Remove rating' });
    await waitFor(() =>
      expect(screen.getByRole('menu', { name: 'Love this' }).contains(document.activeElement)).toBe(
        true,
      ),
    );
    await user.keyboard('{Escape}');
    await waitFor(() => expect(remove).not.toBeInTheDocument());
    await waitFor(() => expect(rated).toHaveFocus());

    await user.click(rated);
    await user.click(await screen.findByRole('menuitem', { name: 'Remove rating' }));
    expect(handleFeedback).toHaveBeenLastCalledWith(
      expect.objectContaining({ feedback: undefined }),
    );
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Love this' })).toHaveFocus());
  });

  it('keeps one row for a saved rating, whose panel adds a note or removes the rating', async () => {
    render(
      <InMenu>
        <Feedback
          handleFeedback={handleFeedback}
          feedback={{ rating: 'thumbsUp', tag: { key: 'accurate_reliable' } } as never}
        />
      </InMenu>,
    );

    expect(screen.queryByRole('menuitem', { name: /Needs improvement/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: /Love this/ }));
    const panel = await screen.findByRole('menu', { name: 'Love this' });
    fireEvent.click(await within(panel).findByRole('menuitem', { name: 'Add details' }));

    const dialog = await screen.findByRole('dialog', { name: 'Feedback' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove rating' }));
    expect(handleFeedback).toHaveBeenLastCalledWith(
      expect.objectContaining({ feedback: undefined }),
    );
  });
});
