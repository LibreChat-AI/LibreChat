/**
 * @jest-environment jsdom
 */
import * as Ariakit from '@ariakit/react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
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
      {
        feedback: { rating, tag: expect.objectContaining({ key }) },
      },
      expect.anything(),
    );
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

  it('returns focus to the rating it came from when a rating given here is cleared', async () => {
    render(
      <InMenu>
        <Feedback handleFeedback={handleFeedback} />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Love this' }));
    const panel = await screen.findByRole('menu', { name: 'Love this' });
    fireEvent.click(await within(panel).findByRole('menuitem', { name: 'Accurate and Reliable' }));
    const rated = await screen.findByRole('menuitemcheckbox', { name: 'Love this' });
    await waitFor(() => expect(rated).toHaveFocus());

    fireEvent.click(rated);
    expect(handleFeedback).toHaveBeenLastCalledWith({ feedback: undefined }, expect.anything());
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Love this' })).toHaveFocus());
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

  it('asks for a comment when a thumbs up is other feedback', async () => {
    render(
      <InMenu>
        <Feedback handleFeedback={handleFeedback} />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Love this' }));
    const panel = await screen.findByRole('menu', { name: 'Love this' });
    fireEvent.click(await within(panel).findByRole('menuitem', { name: 'Other feedback' }));
    const comment = await screen.findByPlaceholderText(
      'Please provide any additional feedback here',
    );
    fireEvent.change(comment, { target: { value: 'Saved me an hour' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(handleFeedback).toHaveBeenLastCalledWith(
      {
        feedback: expect.objectContaining({
          rating: 'thumbsUp',
          text: 'Saved me an hour',
          tag: expect.objectContaining({ key: 'other_feedback' }),
        }),
      },
      expect.anything(),
    );
  });

  it('keeps the comment being typed when the rating it belongs to is saved', async () => {
    const view = (saved = {}) => (
      <InMenu>
        <Feedback handleFeedback={handleFeedback} {...saved} />
      </InMenu>
    );
    const { rerender } = render(view());

    fireEvent.click(screen.getByRole('menuitem', { name: 'Love this' }));
    const panel = await screen.findByRole('menu', { name: 'Love this' });
    fireEvent.click(await within(panel).findByRole('menuitem', { name: 'Other feedback' }));
    const comment = await screen.findByPlaceholderText(
      'Please provide any additional feedback here',
    );
    fireEvent.change(comment, { target: { value: 'Saved me an hour' } });
    rerender(view({ feedback: { rating: 'thumbsUp', tag: 'other_feedback' } }));

    expect(comment).toHaveValue('Saved me an hour');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(handleFeedback).toHaveBeenLastCalledWith(
      {
        feedback: expect.objectContaining({
          rating: 'thumbsUp',
          text: 'Saved me an hour',
          tag: expect.objectContaining({ key: 'other_feedback' }),
        }),
      },
      expect.anything(),
    );
  });

  it('reopens the comment of a saved thumbs up instead of removing it', async () => {
    render(
      <InMenu>
        <Feedback
          handleFeedback={handleFeedback}
          feedback={{ rating: 'thumbsUp', tag: 'other_feedback', text: 'Kept' } as never}
        />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Love this' }));

    expect(await screen.findByDisplayValue('Kept')).toBeInTheDocument();
    expect(handleFeedback).not.toHaveBeenCalled();
  });

  it('keeps the category of saved feedback when its comment is edited after a reload', async () => {
    render(
      <InMenu>
        <Feedback
          handleFeedback={handleFeedback}
          feedback={{ rating: 'thumbsDown', tag: 'other', text: 'First' } as never}
        />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Needs improvement' }));
    fireEvent.change(await screen.findByDisplayValue('First'), { target: { value: 'Edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(handleFeedback).toHaveBeenLastCalledWith(
      {
        feedback: expect.objectContaining({
          rating: 'thumbsDown',
          text: 'Edited',
          tag: expect.objectContaining({ key: 'other' }),
        }),
      },
      expect.anything(),
    );
  });

  it('returns to the saved feedback and says so when saving its comment fails', async () => {
    const showToast = jest.fn();
    handleFeedback.mockImplementation(({ feedback }, events) => {
      if (feedback?.text) {
        events?.onFailed(handleFeedback.mock.calls[0][0].feedback);
      }
    });
    render(
      <MessagePartsHostProvider host={createMessagePartsHost({ useToast: () => showToast })}>
        <InMenu>
          <Feedback handleFeedback={handleFeedback} />
        </InMenu>
      </MessagePartsHostProvider>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Needs improvement' }));
    const panel = await screen.findByRole('menu', { name: 'Needs improvement' });
    fireEvent.click(await within(panel).findByRole('menuitem', { name: 'Other issue' }));
    fireEvent.change(
      await screen.findByPlaceholderText('Please provide any additional feedback here'),
      { target: { value: 'Never saved' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(showToast).toHaveBeenCalledWith({
      message: 'Could not save your feedback. Try again.',
      status: 'error',
    });
    fireEvent.click(
      screen.getByRole('menuitemcheckbox', { name: 'Needs improvement', hidden: true }),
    );
    expect(
      await screen.findByPlaceholderText('Please provide any additional feedback here'),
    ).toHaveValue('');
  });

  it('saves the comment with its rating when the rating alone could not be saved', async () => {
    const showToast = jest.fn();
    handleFeedback.mockImplementationOnce((_input, events) => events?.onFailed());
    render(
      <MessagePartsHostProvider host={createMessagePartsHost({ useToast: () => showToast })}>
        <InMenu>
          <Feedback handleFeedback={handleFeedback} />
        </InMenu>
      </MessagePartsHostProvider>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Needs improvement' }));
    const panel = await screen.findByRole('menu', { name: 'Needs improvement' });
    fireEvent.click(await within(panel).findByRole('menuitem', { name: 'Other issue' }));
    expect(showToast).toHaveBeenCalledTimes(1);
    fireEvent.change(
      await screen.findByPlaceholderText('Please provide any additional feedback here'),
      { target: { value: 'Saved on retry' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(handleFeedback).toHaveBeenCalledTimes(2);
    expect(handleFeedback).toHaveBeenLastCalledWith(
      {
        feedback: expect.objectContaining({
          rating: 'thumbsDown',
          text: 'Saved on retry',
          tag: expect.objectContaining({ key: 'other' }),
        }),
      },
      expect.anything(),
    );
  });

  it('still removes a saved thumbs up without a comment', () => {
    render(
      <InMenu>
        <Feedback
          handleFeedback={handleFeedback}
          feedback={{ rating: 'thumbsUp', tag: 'accurate_reliable' } as never}
        />
      </InMenu>,
    );

    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Love this' }));

    expect(handleFeedback).toHaveBeenCalledTimes(1);
    expect(handleFeedback.mock.calls[0][0].feedback).toBeUndefined();
  });
});
