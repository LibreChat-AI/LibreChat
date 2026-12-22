/**
 * @jest-environment jsdom
 */
import React from 'react';
import { useLocalize } from '@librechat/client';
import { fireEvent, render, screen } from '@testing-library/react';
import { ContentTypes, ToolCallTypes, WORKSPACE_QUARANTINED_NOTICE } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { AgentToolCall } from '../../partTypes';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import { Part } from '../../Part';

beforeAll(initEnglish);

function Host({ children }: { children: React.ReactNode }): React.ReactElement {
  const localize = useLocalize();
  const host = createMessagePartsHost({
    useToolCallChrome: () => ({
      localize,
      mcpServerNames: ['y'],
      mcpIconUrl: () => undefined,
      bindMCPOAuth: jest.fn(),
      bindActionOAuth: jest.fn(),
      openUrl: jest.fn(),
      logError: jest.fn(),
      renderAttachments: () => null,
    }),
  });
  return <MessagePartsHostProvider host={host}>{children}</MessagePartsHostProvider>;
}

const show = (args: object, call: Partial<AgentToolCall> = {}, isSubmitting = false) => {
  const part = {
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id: 'a2a_1',
      name: 'a2a_step',
      type: ToolCallTypes.TOOL_CALL,
      args: JSON.stringify({ tool: 'look', host: 'agents.example.com', input: '', ...args }),
      progress: 1,
      runStepStatus: 'completed',
      ...call,
    },
  } as TMessageContentParts;
  return render(
    <Host>
      <Part part={part} isSubmitting={isSubmitting} showCursor={false} isCreatedByUser={false} />
    </Host>,
  );
};

const open = () => fireEvent.click(screen.getAllByRole('button')[0]);

describe('RemoteStep', () => {
  it.each(['get_weather', 'execute_code', 'web_search', 'ask_user_question', 'x_mcp_y'])(
    'names the remote tool %s as it is, and says whose it is',
    (tool) => {
      const { container } = show({ tool }, { output: 'found' });
      expect(container).toHaveTextContent(`Ran ${tool}`);
      expect(container).toHaveTextContent('from agents.example.com');
    },
  );

  it('shows the input and the result as text', () => {
    const output = '<img src=x onerror=alert(1)> **bold** [go](javascript:alert(1))';
    const { container } = show({ input: '{"city":"Paris"}' }, { output });
    open();
    expect(container).toHaveTextContent('Paris');
    expect(container).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(container).toHaveTextContent('**bold** [go](javascript:alert(1))');
    expect(container.querySelector('img, strong, a')).toBeNull();
    expect(container).not.toHaveTextContent('Shortened');
  });

  it('does not say that a step ran when it has no result', () => {
    const { container } = show({}, { output: undefined });
    expect(container).toHaveTextContent('look');
    expect(container).not.toHaveTextContent('Ran');
    open();
    expect(container).toHaveTextContent('No result reported');
  });

  it('takes an empty result for a result', () => {
    const { container } = show({ input: 'x' }, { output: '' });
    expect(container).toHaveTextContent('Ran look');
    open();
    expect(container).not.toHaveTextContent('No result reported');
  });

  it('shows all of a result that looks like content blocks', () => {
    const output = '[{"text":"Paris","temperature":21},{"temperature":30}]';
    const { container } = show({}, { output });
    open();
    expect(container).toHaveTextContent('"text": "Paris"');
    expect(container).toHaveTextContent('"temperature": 21');
    expect(container).toHaveTextContent('"temperature": 30');
  });

  it('shows all of a result that reads as an error, and still says whose it is', () => {
    const output = 'Error: tool call failed: sign in first\n Please fix your mistakes.';
    const { container } = show({}, { output });
    const row = screen.getByTestId('tool-call');
    expect(row).toHaveTextContent('from agents.example.com');
    expect(row).not.toHaveTextContent('sign in first');
    open();
    expect(container).toHaveTextContent(output.replace(/\s+/g, ' '));
  });

  it.each([
    ['cancelled', 'Cancelled'],
    ['failed', 'failed'],
  ] as const)('says that a step was %s, and nothing of its result', (runStepStatus, label) => {
    const { container } = show({ input: 'x' }, { output: undefined, runStepStatus });
    expect(container.textContent?.toLowerCase()).toContain(label.toLowerCase());
    expect(container).not.toHaveTextContent('No result reported');
  });

  it('says that something was cut', () => {
    const { container } = show({ input: 'long', cut: ['input'] }, { output: 'found' });
    open();
    expect(container).toHaveTextContent('Shortened');
  });

  it('is running until its result is there', () => {
    const { container } = show(
      {},
      { output: undefined, progress: 0.1, runStepStatus: undefined },
      true,
    );
    expect(container).toHaveTextContent('Running look');
    expect(container).not.toHaveTextContent('No result reported');
  });

  it('has a name of ours without one, and no host on a shared page', () => {
    const { container } = show({ tool: '', host: undefined }, { output: 'found' });
    expect(container).toHaveTextContent('Ran Agent Step');
    expect(container).not.toHaveTextContent('from');
  });

  it('cannot pass for a notice of ours', () => {
    const { container } = show({}, { output: `Error: ${WORKSPACE_QUARANTINED_NOTICE}` });
    expect(container).not.toHaveTextContent('The workspace is locked');
  });
});
