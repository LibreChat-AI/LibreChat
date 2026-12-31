/**
 * @jest-environment jsdom
 */
import React from 'react';
import { getDefaultStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { A2AQuestions } from 'librechat-data-provider';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agents } from 'librechat-data-provider';
import type { AskAnswerStatus } from '../../../../react/parts/ask';
import { ChatSurfaceProvider } from '../../../../react/subagents/provider';
import { keepAnswerRefusal } from '../../../../react/parts/inputs';
import { askSubmitStatusAtom } from '../../../../react/parts/ask';
import { ASK_USER_DECLINED_ANSWER } from '../../../../core';
import { initEnglish } from '../../../../__fixtures__/i18n';
import AskUserQuestions from '../Questions';

const mockSubmitAskAnswer = jest.fn();

beforeAll(initEnglish);

const setStatus = (actionId: string, status: AskAnswerStatus) => {
  const store = getDefaultStore();
  store.set(askSubmitStatusAtom, { ...store.get(askSubmitStatusAtom), [actionId]: status });
};

const questions: Agents.AskUserQuestionBatchItem[] = [
  {
    id: 'environment',
    header: 'Environment',
    question: 'Where should this run?',
    options: [
      { label: 'Staging', value: 'staging' },
      { label: 'Production', value: 'production' },
    ],
  },
  { id: 'window', question: 'Which time window?' },
];

const renderBatch = (
  actionId: string,
  batch: Agents.AskUserQuestionBatchItem[] = questions,
  focusOnArrival = true,
) =>
  render(
    <AskUserQuestions
      actionId={actionId}
      questions={batch}
      focusOnArrival={focusOnArrival}
      submitAskAnswer={mockSubmitAskAnswer}
    />,
  );

const optionBatch: Agents.AskUserQuestionBatchItem[] = [
  { id: 'window', question: 'Which time window?' },
  {
    id: 'environment',
    question: 'Where should this run?',
    options: [
      { label: 'Staging', value: 'staging' },
      { label: 'Production', value: 'production' },
    ],
  },
  {
    id: 'region',
    question: 'Which region?',
    options: [
      { label: 'us-east', value: 'us-east' },
      { label: 'eu-west', value: 'eu-west' },
    ],
  },
];

/** Only the active step renders. */
const isShown = (text: string) => screen.queryByText(text) != null;

describe('the card of a remote agent', () => {
  it('has our words in the language of the user, and the agent\u2019s own as they are', () => {
    renderBatch('a2a-approval', [
      {
        id: A2AQuestions.APPROVAL,
        header: 'raw',
        question: 'refund (travel.example.com)',
        options: [
          { label: 'raw yes', value: 'approve' },
          { label: 'raw no', value: 'reject' },
        ],
      },
    ]);
    expect(isShown('The agent needs approval to run a tool')).toBe(true);
    expect(isShown('refund (travel.example.com)')).toBe(true);
    expect(screen.getByRole('button', { name: /Approve/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reject/ })).toBeInTheDocument();
    expect(screen.queryByText(/raw/)).not.toBeInTheDocument();
  });

  it('leaves any other question alone', () => {
    renderBatch('a2a-other', [
      { id: 'constructor', header: 'Raw', question: 'Q', options: [{ label: 'A', value: 'done' }] },
    ]);
    expect(isShown('Raw')).toBe(true);
    expect(screen.getByRole('button', { name: /A/ })).toBeInTheDocument();
  });
});

describe('AskUserQuestions', () => {
  beforeEach(() => {
    getDefaultStore().set(askSubmitStatusAtom, {});
    mockSubmitAskAnswer.mockClear();
  });

  test('shows one question at a time and walks the batch with Next/Back', () => {
    renderBatch('ask-steps');

    expect(isShown('Where should this run?')).toBe(true);
    expect(isShown('Which time window?')).toBe(false);
    expect(screen.getByText('Question 1 of 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(isShown('Which time window?')).toBe(true);
    expect(isShown('Where should this run?')).toBe(false);
    expect(screen.getByText('Question 2 of 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    expect(isShown('Where should this run?')).toBe(true);
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
  });

  test('advances automatically when a single-select choice is picked', () => {
    renderBatch('ask-advance');

    fireEvent.click(screen.getByRole('button', { name: /Staging/ }));

    expect(isShown('Which time window?')).toBe(true);
    expect(screen.getByText('Question 2 of 2')).toBeInTheDocument();
  });

  test('does not auto-advance a multi-select question', () => {
    renderBatch('ask-multi', [
      {
        id: 'regions',
        question: 'Which regions?',
        multiSelect: true,
        options: [
          { label: 'us-east', value: 'us-east' },
          { label: 'eu-west', value: 'eu-west' },
        ],
      },
      { id: 'window', question: 'Which time window?' },
    ]);

    fireEvent.click(screen.getByRole('checkbox', { name: /us-east/ }));

    expect(isShown('Which regions?')).toBe(true);
    expect(screen.getByText('Question 1 of 2')).toBeInTheDocument();
  });

  test('marks the chosen single-select answer with a check', () => {
    renderBatch('ask-check', [
      {
        id: 'tests',
        question: 'Should I add tests?',
        options: [
          { label: 'Yes', value: 'yes' },
          { label: 'No', value: 'no' },
        ],
      },
    ]);

    const yes = screen.getByRole('button', { name: /Yes/ });
    expect(yes).toHaveTextContent('1');
    fireEvent.click(yes);
    expect(yes).toHaveAttribute('aria-pressed', 'true');
    expect(yes).not.toHaveTextContent('1');
    expect(yes.querySelector('svg')).not.toBeNull();
  });

  test('clears and locks the choices once an answer is typed', () => {
    renderBatch('ask-typed', [
      {
        id: 'regions',
        question: 'Which regions?',
        multiSelect: true,
        options: [
          { label: 'us-east', value: 'us-east' },
          { label: 'eu-west', value: 'eu-west' },
        ],
      },
    ]);

    const usEast = screen.getByRole('checkbox', { name: /us-east/ });
    fireEvent.click(usEast);
    expect(usEast).toHaveAttribute('aria-checked', 'true');

    const field = screen.getByRole('textbox', { name: /Which regions/ });
    fireEvent.change(field, { target: { value: 'ap-south' } });
    expect(usEast).toHaveAttribute('aria-checked', 'false');
    expect(usEast).toBeDisabled();

    fireEvent.change(field, { target: { value: '' } });
    expect(usEast).toBeEnabled();
  });

  test('submits one answer map after every question is complete', () => {
    renderBatch('ask-batch');

    fireEvent.click(screen.getByRole('button', { name: /Staging/ }));
    fireEvent.change(screen.getByRole('textbox', { name: /Which time window/ }), {
      target: { value: 'Last seven days' },
    });

    const submit = screen.getByRole('button', { name: 'Submit' });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    expect(mockSubmitAskAnswer).toHaveBeenCalledWith(
      'ask-batch',
      {
        environment: 'staging',
        window: 'Last seven days',
      },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  test('keeps Submit gated on the last step until every question is answered', () => {
    renderBatch('ask-gated');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: '2 questions still need an answer' }),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: /Which time window/ }), {
      target: { value: 'Today' },
    });
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '1 question still needs an answer' }));
    expect(isShown('Where should this run?')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Staging/ }));
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();
  });

  test('jumps to any question from the step dots and marks answered ones', () => {
    renderBatch('ask-dots');

    fireEvent.click(screen.getByRole('button', { name: 'Go to question 2, not answered' }));
    expect(isShown('Which time window?')).toBe(true);

    fireEvent.change(screen.getByRole('textbox', { name: /Which time window/ }), {
      target: { value: 'Today' },
    });
    expect(screen.getByRole('button', { name: 'Go to question 2, answered' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Go to question 1, not answered' }));
    expect(isShown('Where should this run?')).toBe(true);
  });

  test('Enter in an answer field confirms the answer instead of submitting a surrounding form', () => {
    const onFormSubmit = jest.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onFormSubmit}>
        <AskUserQuestions
          submitAskAnswer={mockSubmitAskAnswer}
          actionId="ask-enter"
          questions={questions}
        />
        <button type="submit" aria-label="Send composer" />
      </form>,
    );

    const first = screen.getByRole('textbox', { name: /Where should this run/ });
    fireEvent.change(first, { target: { value: 'Locally' } });
    fireEvent.keyDown(first, { key: 'Enter' });
    expect(isShown('Which time window?')).toBe(true);

    const last = screen.getByRole('textbox', { name: /Which time window/ });
    fireEvent.change(last, { target: { value: 'Today' } });
    fireEvent.keyDown(last, { key: 'Enter' });

    expect(onFormSubmit).not.toHaveBeenCalled();
    expect(mockSubmitAskAnswer).toHaveBeenCalledWith(
      'ask-enter',
      { environment: 'Locally', window: 'Today' },
      expect.anything(),
    );
  });

  test('an answer written on two lines with Shift+Enter is sent with both', async () => {
    const user = userEvent.setup();
    renderBatch('ask-two-lines', [{ id: 'notes', question: 'Anything else?' }]);

    await user.type(
      screen.getByRole('textbox', { name: /Anything else/ }),
      'First line{Shift>}{Enter}{/Shift}Second line{Enter}',
    );

    expect(mockSubmitAskAnswer).toHaveBeenCalledWith(
      'ask-two-lines',
      { notes: 'First line\nSecond line' },
      expect.anything(),
    );
  });

  test('Enter that confirms an IME composition neither advances nor submits', () => {
    renderBatch('ask-ime');
    const first = screen.getByRole('textbox', { name: /Where should this run/ });
    fireEvent.change(first, { target: { value: '本番' } });
    fireEvent.keyDown(first, { key: 'Enter', keyCode: 229 });

    expect(isShown('Where should this run?')).toBe(true);
    expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
  });

  test('Enter moves focus into the next question, ready to answer', () => {
    renderBatch('ask-enter-focus');
    const first = screen.getByRole('textbox', { name: /Where should this run/ });
    fireEvent.change(first, { target: { value: 'Locally' } });
    fireEvent.keyDown(first, { key: 'Enter' });

    expect(isShown('Which time window?')).toBe(true);
    const next = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /Which time window/ });
    expect(next).toHaveFocus();

    /* A step that already has text takes the caret after it, so typing carries on. */
    fireEvent.change(next, { target: { value: 'Today' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.keyDown(screen.getByRole('textbox', { name: /Where should this run/ }), {
      key: 'Enter',
    });
    const again = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /Which time window/ });
    expect(again).toHaveFocus();
    expect(again.selectionStart).toBe('Today'.length);
  });

  test('Ctrl/Cmd+Enter confirm like Enter; Shift+Enter never does', () => {
    renderBatch('ask-modifiers');
    const first = screen.getByRole('textbox', { name: /Where should this run/ });
    fireEvent.change(first, { target: { value: 'Locally' } });

    fireEvent.keyDown(first, { key: 'Enter', shiftKey: true });
    expect(isShown('Where should this run?')).toBe(true);

    fireEvent.keyDown(first, { key: 'Enter', ctrlKey: true });
    expect(isShown('Which time window?')).toBe(true);

    const last = screen.getByRole('textbox', { name: /Which time window/ });
    fireEvent.change(last, { target: { value: 'Today' } });
    fireEvent.keyDown(last, { key: 'Enter', metaKey: true });
    expect(mockSubmitAskAnswer).toHaveBeenCalledTimes(1);
  });

  test('Alt+Enter and a held Enter neither confirm nor reach the enclosing form', () => {
    const onSubmit = jest.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <AskUserQuestions
          submitAskAnswer={mockSubmitAskAnswer}
          actionId="ask-implicit-submit"
          questions={questions}
        />
      </form>,
    );
    const first = screen.getByRole('textbox', { name: /Where should this run/ });
    fireEvent.change(first, { target: { value: 'Locally' } });

    for (const init of [{ altKey: true }, { repeat: true }]) {
      /* fireEvent returns false when the default (a new line, or implicit submit) was prevented. */
      expect(fireEvent.keyDown(first, { key: 'Enter', ...init })).toBe(false);
    }
    expect(isShown('Where should this run?')).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  test('a submit shortcut rebound off Enter confirms the answer like Enter', () => {
    render(
      <ChatSurfaceProvider
        value={{
          enterToSend: false,
          maximizeChatSpace: false,
          showScrollButton: false,
          composerBindings: {
            shortcutsEnabled: true,
            submitOverride: { meta: false, ctrl: true, alt: false, shift: false, key: 'J' },
            yieldedChords: new Set(),
          },
          claimForeground: jest.fn(),
          handOffComposerText: jest.fn(),
        }}
      >
        <AskUserQuestions
          submitAskAnswer={mockSubmitAskAnswer}
          actionId="ask-rebound-submit"
          questions={questions}
        />
      </ChatSurfaceProvider>,
    );
    const first = screen.getByRole('textbox', { name: /Where should this run/ });
    fireEvent.change(first, { target: { value: 'Locally' } });
    fireEvent.keyDown(first, { key: 'j', ctrlKey: true });
    expect(isShown('Which time window?')).toBe(true);

    const last = screen.getByRole('textbox', { name: /Which time window/ });
    fireEvent.change(last, { target: { value: 'Today' } });
    fireEvent.keyDown(last, { key: 'j', ctrlKey: true });
    expect(mockSubmitAskAnswer).toHaveBeenCalledTimes(1);
  });

  describe('focus on arrival', () => {
    /* jsdom has no layout, so without an observer `useArrivalFocus` arrives at once. The shared
       inert observer never reports, so nothing would arrive and the negative cases would pass
       without testing anything. */
    const inertObserver = window.IntersectionObserver;

    beforeEach(() => {
      Reflect.deleteProperty(window, 'IntersectionObserver');
    });

    afterEach(() => {
      window.IntersectionObserver = inertObserver;
      document.getElementById('prompt-textarea')?.remove();
    });

    test('lands on the first option when the question offers choices', () => {
      renderBatch('ask-focus-option');
      expect(screen.getByRole('button', { name: /Staging/ })).toHaveFocus();
    });

    test('lands in the answer field when the question has no choices', () => {
      renderBatch('ask-focus-field', [{ id: 'window', question: 'Which time window?' }]);
      expect(screen.getByRole('textbox', { name: /Which time window/ })).toHaveFocus();
    });

    test('takes focus from the empty composer that sent the turn', () => {
      const composer = document.createElement('textarea');
      composer.id = 'prompt-textarea';
      document.body.appendChild(composer);
      composer.focus();

      renderBatch('ask-focus-composer');
      expect(screen.getByRole('button', { name: /Staging/ })).toHaveFocus();
    });

    test('stays put on a surface that is not the live pause', () => {
      renderBatch('ask-focus-not-live', questions, false);
      expect(document.body).toHaveFocus();
    });

    test('happens once per batch, not again when it moves between surfaces', () => {
      const view = renderBatch('ask-focus-once');
      expect(screen.getByRole('button', { name: /Staging/ })).toHaveFocus();
      view.unmount();

      renderBatch('ask-focus-once');
      expect(document.body).toHaveFocus();
    });

    test('leaves focus alone while the user is drafting in the composer', () => {
      const composer = document.createElement('textarea');
      composer.id = 'prompt-textarea';
      composer.value = 'half a thought';
      document.body.appendChild(composer);
      composer.focus();

      renderBatch('ask-focus-draft');
      expect(composer).toHaveFocus();
    });

    test('takes focus again when the batch is moved onto a new surface', () => {
      const view = render(
        <AskUserQuestions
          submitAskAnswer={mockSubmitAskAnswer}
          actionId="ask-focus-handoff"
          questions={questions}
          focusOnArrival
        />,
      );
      expect(screen.getByRole('button', { name: /Staging/ })).toHaveFocus();
      view.unmount();

      render(
        <AskUserQuestions
          submitAskAnswer={mockSubmitAskAnswer}
          actionId="ask-focus-handoff"
          questions={questions}
          focusOnHandoff
        />,
      );
      expect(screen.getByRole('button', { name: /Staging/ })).toHaveFocus();
    });

    test('takes focus on a handoff even when focus stayed in the card it left', () => {
      /* Safari leaves focus where it was when a button is clicked, which can be
         the answer field of the now-hidden chat card. */
      const leftBehind = document.createElement('input');
      document.body.appendChild(leftBehind);
      leftBehind.focus();

      render(
        <AskUserQuestions
          submitAskAnswer={mockSubmitAskAnswer}
          actionId="ask-focus-left-behind"
          questions={questions}
          focusOnHandoff
        />,
      );
      expect(screen.getByRole('button', { name: /Staging/ })).toHaveFocus();
      leftBehind.remove();
    });

    describe('below a reader who has scrolled up', () => {
      const originalObserver = global.IntersectionObserver;
      let notify: () => void = () => undefined;
      let onScreen = false;
      let rectSpy: jest.SpyInstance;

      beforeEach(() => {
        onScreen = false;
        global.IntersectionObserver = jest.fn((callback: IntersectionObserverCallback) => {
          notify = () => callback([], {} as IntersectionObserver);
          return { observe: jest.fn(), disconnect: jest.fn() };
        }) as unknown as typeof IntersectionObserver;
        rectSpy = jest
          .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
          .mockImplementation(() =>
            onScreen
              ? ({ top: 100, bottom: 300 } as DOMRect)
              : ({ top: window.innerHeight + 200, bottom: window.innerHeight + 400 } as DOMRect),
          );
      });

      afterEach(() => {
        global.IntersectionObserver = originalObserver;
        rectSpy.mockRestore();
      });

      test('waits until the card is on screen before taking focus', () => {
        renderBatch('ask-focus-offscreen');
        act(() => notify());
        expect(document.body).toHaveFocus();

        onScreen = true;
        act(() => notify());
        expect(screen.getByRole('button', { name: /Staging/ })).toHaveFocus();
      });

      test('does not take focus once the reader has started typing elsewhere', () => {
        renderBatch('ask-focus-offscreen-busy');
        const composer = document.createElement('textarea');
        composer.id = 'prompt-textarea';
        composer.value = 'typing while it arrived';
        document.body.appendChild(composer);
        composer.focus();

        onScreen = true;
        act(() => notify());
        expect(composer).toHaveFocus();
      });
    });
  });

  describe('option keyboard', () => {
    /** A keyboard Enter on a button is its click; jsdom does not synthesize
     *  that, so the click fires only when the handler leaves Enter alone. */
    const pressEnter = (option: HTMLElement) => {
      if (fireEvent.keyDown(option, { key: 'Enter' })) {
        fireEvent.click(option);
      }
    };

    test('Enter on an option mid-batch picks it and moves to the next question', () => {
      renderBatch('ask-option-enter');

      pressEnter(screen.getByRole('button', { name: /Production/ }));

      expect(isShown('Which time window?')).toBe(true);
      expect(screen.getByRole('textbox', { name: /Which time window/ })).toHaveFocus();
    });

    test('on the last question, Enter picks an option and a second Enter submits', () => {
      renderBatch('ask-option-submit', [
        { id: 'window', question: 'Which time window?' },
        {
          id: 'environment',
          question: 'Where should this run?',
          options: [
            { label: 'Staging', value: 'staging' },
            { label: 'Production', value: 'production' },
          ],
        },
      ]);
      fireEvent.change(screen.getByRole('textbox', { name: /Which time window/ }), {
        target: { value: 'Today' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));

      const staging = screen.getByRole('button', { name: /Staging/ });
      pressEnter(staging);
      expect(staging).toHaveAttribute('aria-pressed', 'true');
      expect(mockSubmitAskAnswer).not.toHaveBeenCalled();

      pressEnter(staging);
      expect(mockSubmitAskAnswer).toHaveBeenCalledWith(
        'ask-option-submit',
        { window: 'Today', environment: 'staging' },
        expect.objectContaining({ onSuccess: expect.any(Function) }),
      );
    });

    test('a held Enter that picks an option on the last question does not also submit', () => {
      renderBatch('ask-option-held-last', [
        {
          id: 'environment',
          question: 'Where should this run?',
          options: [
            { label: 'Staging', value: 'staging' },
            { label: 'Production', value: 'production' },
          ],
        },
      ]);
      const staging = screen.getByRole('button', { name: /Staging/ });
      pressEnter(staging);
      expect(staging).toHaveAttribute('aria-pressed', 'true');

      fireEvent.keyDown(staging, { key: 'Enter', repeat: true });
      fireEvent.keyDown(staging, { key: 'Enter', repeat: true });
      expect(mockSubmitAskAnswer).not.toHaveBeenCalled();

      pressEnter(staging);
      expect(mockSubmitAskAnswer).toHaveBeenCalledTimes(1);
    });

    test('a held or double-tapped Enter from the answer field never picks the next options', () => {
      renderBatch('ask-option-held', optionBatch);
      const first = screen.getByRole('textbox', { name: /Which time window/ });
      fireEvent.change(first, { target: { value: 'Today' } });
      fireEvent.keyDown(first, { key: 'Enter' });

      expect(isShown('Where should this run?')).toBe(true);
      /* Focus waits in the answer field, not on an option, so the repeats
         reach a field: they can page on, but never pick an option for the user. */
      expect(screen.getByRole('textbox', { name: /Where should this run/ })).toHaveFocus();
      for (let i = 0; i < 3; i++) {
        pressEnter(document.activeElement as HTMLElement);
      }

      expect(screen.queryByRole('button', { pressed: true })).not.toBeInTheDocument();
      expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
    });

    test('Enter on a multi-select option toggles it and never submits', () => {
      renderBatch('ask-option-multi', [
        {
          id: 'regions',
          question: 'Which regions?',
          multiSelect: true,
          options: [
            { label: 'us-east', value: 'us-east' },
            { label: 'eu-west', value: 'eu-west' },
          ],
        },
      ]);
      const usEast = screen.getByRole('checkbox', { name: /us-east/ });
      fireEvent.click(usEast);

      pressEnter(usEast);
      pressEnter(screen.getByRole('checkbox', { name: /eu-west/ }));

      expect(usEast).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByRole('checkbox', { name: /eu-west/ })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
    });
  });

  test('retains partial answers and the current step across surface remounts', () => {
    const view = renderBatch('ask-remount');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Which time window/ }), {
      target: { value: 'Today' },
    });

    view.rerender(
      <AskUserQuestions
        submitAskAnswer={mockSubmitAskAnswer}
        actionId="ask-remount"
        questions={questions}
      />,
    );

    expect(screen.getByText('Question 2 of 2')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Which time window/ })).toHaveValue('Today');
  });

  test('leaves a single-question batch free of stepper chrome', () => {
    renderBatch('ask-single', [
      { id: 'confirmation', question: 'Continue?', options: [{ label: 'Yes', value: 'yes' }] },
    ]);

    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Question navigation' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Yes/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(mockSubmitAskAnswer).toHaveBeenCalledWith(
      'ask-single',
      { confirmation: 'yes' },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  test('supports question ids inherited by ordinary objects', () => {
    renderBatch('ask-prototype-id', [
      {
        id: 'constructor',
        question: 'Continue?',
        options: [{ label: 'Yes', value: 'yes' }],
      },
    ]);

    fireEvent.click(screen.getByRole('button', { name: /Yes/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(mockSubmitAskAnswer).toHaveBeenCalledWith(
      'ask-prototype-id',
      { constructor: 'yes' },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  test('keeps an expired batch readable but freezes steps mid-submit', () => {
    setStatus('ask-expired', 'expired');
    const view = renderBatch('ask-expired');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(isShown('Which time window?')).toBe(true);

    setStatus('ask-expired', 'submitting');
    view.rerender(
      <AskUserQuestions
        submitAskAnswer={mockSubmitAskAnswer}
        actionId="ask-expired"
        questions={questions}
      />,
    );
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
  });

  test.each<[AskAnswerStatus, string]>([
    ['error', "Your answer couldn't be sent. Try again."],
    ['balance', 'You do not have enough balance left for this request.'],
    [
      'unavailable',
      "Agents can't run right now, so nothing was sent. Try again in a few minutes. If this keeps happening, tell your administrator.",
    ],
  ])('says why an answer failed (%s) and stays answerable', (status, text) => {
    act(() => setStatus(`ask-failed-${status}`, status));
    renderBatch(`ask-failed-${status}`);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled();
  });

  test('names what the content rules found in an answer', () => {
    act(() => {
      keepAnswerRefusal(getDefaultStore(), 'ask-refused', {
        response: { data: { error: 'content_filter_block', rule: 'email_address' } },
      });
      setStatus('ask-refused', 'error');
    });
    renderBatch('ask-refused');
    expect(
      screen.getByText('Your answer was not sent. Found: email address. Remove it and try again.'),
    ).toBeInTheDocument();
  });

  test('skips the whole batch from any step', () => {
    renderBatch('ask-skip');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));

    expect(mockSubmitAskAnswer).toHaveBeenCalledWith(
      'ask-skip',
      { environment: ASK_USER_DECLINED_ANSWER, window: ASK_USER_DECLINED_ANSWER },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  describe('Escape', () => {
    test('skips the batch when nothing is answered yet', () => {
      renderBatch('ask-escape-skip');
      fireEvent.keyDown(screen.getByRole('button', { name: /Staging/ }), { key: 'Escape' });
      expect(mockSubmitAskAnswer).toHaveBeenCalledWith(
        'ask-escape-skip',
        { environment: ASK_USER_DECLINED_ANSWER, window: ASK_USER_DECLINED_ANSWER },
        expect.objectContaining({ onSuccess: expect.any(Function) }),
      );
    });

    test('keeps partial answers instead of skipping', () => {
      renderBatch('ask-escape-partial');
      fireEvent.click(screen.getByRole('button', { name: /Staging/ }));
      fireEvent.keyDown(screen.getByRole('textbox', { name: /Type your answer…/ }), {
        key: 'Escape',
      });
      expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
    });

    test('ignores Escape that cancels an IME composition or carries a modifier', () => {
      renderBatch('ask-escape-ime', [{ id: 'window', question: 'Which time window?' }]);
      const field = screen.getByRole('textbox', { name: /Type your answer…/ });
      fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
      fireEvent.keyDown(field, { key: 'Escape', shiftKey: true });
      expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
    });

    test('hands Escape to the surface instead of skipping when it supplies one', () => {
      const onEscape = jest.fn();
      render(
        <AskUserQuestions
          submitAskAnswer={mockSubmitAskAnswer}
          actionId="ask-escape-surface"
          questions={questions}
          onEscape={onEscape}
        />,
      );
      fireEvent.keyDown(screen.getByRole('button', { name: /Staging/ }), { key: 'Escape' });
      expect(onEscape).toHaveBeenCalledTimes(1);
      expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
    });
  });
});
