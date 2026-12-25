/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import type { SteeringControls } from '../../../../react/steering/useSteering';
import type { ComposerActionsProps } from '../Actions';
import { initEnglish } from '../../../../__fixtures__/i18n';
import ComposerActions from '../Actions';

beforeAll(initEnglish);

jest.mock('@ariakit/react', () => ({
  ...jest.requireActual('@ariakit/react'),
  HovercardProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  HovercardAnchor: ({ render }: { render: React.ReactElement }) => render,
  Hovercard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const steering = (overrides: Partial<SteeringControls> = {}): SteeringControls =>
  ({
    effectiveAction: 'steer',
    canSteer: true,
    canControlGeneration: true,
    pausedOnApproval: false,
    duringRunActive: false,
    steerFromComposer: jest.fn(() => true),
    queueFromComposer: jest.fn(() => true),
    interruptSteer: jest.fn(() => true),
    ...overrides,
  }) as unknown as SteeringControls;

const renderActions = (props: Partial<ComposerActionsProps> = {}) =>
  render(
    <ComposerActions
      text=""
      submitButtonRef={React.createRef<HTMLButtonElement>()}
      isSubmitting={false}
      answersAsk={false}
      hasEndpoint
      steering={steering()}
      isNewConversation={false}
      getText={() => ''}
      onConsumed={jest.fn()}
      enterToSend
      fileCount={0}
      sendDisabled={false}
      duringRunDisabled={false}
      showStopButton={false}
      setShowStopButton={jest.fn()}
      stop={jest.fn()}
      canStop
      isPreparingFromUrl={false}
      {...props}
    />,
  );

const sendButton = () => screen.queryByTestId('send-button');
const stopButton = () => screen.queryByRole('button', { name: /Stop generating/ });

describe('ComposerActions', () => {
  it('offers send when idle, and nothing without an endpoint', () => {
    const { unmount } = renderActions({ text: 'hello' });
    expect(sendButton()).toBeEnabled();
    unmount();

    const { container } = renderActions({ hasEndpoint: false, text: 'hello' });
    expect(sendButton()).toBeNull();
    const spacer = container.querySelector('[aria-hidden="true"]');
    expect(spacer).not.toBeNull();
    expect(spacer).toHaveClass('size-theme-control', 'touch:size-theme-control-touch');
  });

  it('offers send for replies to quoted passages alone, also during a run', () => {
    const { unmount } = renderActions();
    expect(sendButton()).toBeDisabled();
    unmount();
    const idle = renderActions({ hasReplies: true });
    expect(sendButton()).toBeEnabled();
    idle.unmount();
    renderActions({
      hasReplies: true,
      isSubmitting: true,
      showStopButton: true,
      steering: steering({ duringRunActive: true }),
    });
    expect(screen.getByTestId('during-run-send-button')).toBeEnabled();
  });

  it('shows Stop while a run goes and the draft is empty', () => {
    renderActions({
      isSubmitting: true,
      showStopButton: true,
      steering: steering({ duringRunActive: true }),
    });
    expect(stopButton()).toBeVisible();
    expect(sendButton()).toBeNull();
  });

  it('swaps in the during-run send once there is text, keeping Stop mounted but hidden', () => {
    renderActions({
      text: 'actually, use the other file',
      isSubmitting: true,
      showStopButton: true,
      steering: steering({ duringRunActive: true }),
    });
    expect(screen.getByTestId('during-run-send-button')).toBeInTheDocument();
    expect(screen.getByTestId('stop-generation-button')).toHaveAttribute('hidden');
  });

  it('exposes the during-run submit target for an inlineable paste without typed text', () => {
    renderActions({
      text: '',
      hasInlinePaste: true,
      isSubmitting: true,
      showStopButton: true,
      steering: steering({ duringRunActive: true }),
    });
    expect(screen.getByTestId('during-run-send-button')).toBeEnabled();
    expect(screen.getByTestId('stop-generation-button')).toHaveAttribute('hidden');
  });

  it('keeps Stop for files that do not provide an inline paste fallback', () => {
    renderActions({
      text: '',
      fileCount: 1,
      isSubmitting: true,
      showStopButton: true,
      steering: steering({ duringRunActive: true }),
    });
    expect(screen.queryByTestId('during-run-send-button')).toBeNull();
    expect(stopButton()).toBeVisible();
  });

  it('keeps a disabled send while the run has not yet offered Stop', () => {
    renderActions({ text: 'hello', isSubmitting: true });
    expect(sendButton()).toBeDisabled();
  });

  it('sends an ask answer even while the run is paused on it', () => {
    renderActions({ text: 'yes', isSubmitting: true, answersAsk: true, showStopButton: true });
    expect(sendButton()).toBeEnabled();
  });
});
