import { ErrorTypes } from 'librechat-data-provider';
import {
  CodeInterpreterSpreadsheetUnavailableError,
  createStatefulCodeEnvironmentPolicyError,
} from '../errors';
import { getHostErrorMessage, getPlainErrorText, markChatSentence } from './host';
import { AgentExecutionAdmissionError } from '../remote/lifecycle';
import { MCPAuthenticationRejectedError } from '~/mcp/errors';
import { CodeWorkspaceSelectionError } from '~/code/errors';
import { AgentAttachmentLimitError } from '../attachments';
import { FileInputError } from '../remote/documentUrl';

describe('getHostErrorMessage', () => {
  it.each([
    new FileInputError('File not found.', 404),
    new CodeWorkspaceSelectionError('required'),
    new AgentAttachmentLimitError('count', 12, 10),
    new MCPAuthenticationRejectedError('warehouse', false),
    new AgentExecutionAdmissionError(
      'Agent execution was already admitted',
      'RUN_ALREADY_ADMITTED',
    ),
    createStatefulCodeEnvironmentPolicyError('cloud'),
    new CodeInterpreterSpreadsheetUnavailableError(),
  ])('keeps what this host says: %s', (error) => {
    expect(getHostErrorMessage(error)).toBe(error.message);
  });

  it('keeps the type of a typed message, and nothing else of it', () => {
    const message = JSON.stringify({ type: ErrorTypes.NO_USER_KEY, info: 'gateway.internal' });
    expect(getHostErrorMessage(new Error(message))).toBe(
      JSON.stringify({ type: ErrorTypes.NO_USER_KEY }),
    );
  });

  it.each([
    new Error('connect ECONNREFUSED 10.0.0.7:27017'),
    new Error('{"type":"something_else"}'),
    new Error('{"type"'),
    new Error('{}'),
    Object.assign(new Error('E11000 duplicate key'), { code: 11000 }),
    Object.assign(new Error('account acme-prod'), { status: 400, code: 'bad_request' }),
    'File not found.',
    null,
  ])('has no text for %s', (error) => {
    expect(getHostErrorMessage(error)).toBeUndefined();
  });
});

describe('markChatSentence and getPlainErrorText', () => {
  it('stores a stable code beside the fallback sentence and extracts plain text', () => {
    const sentence = 'The reply could not be saved while it was waiting for your answer';
    const stored = markChatSentence(sentence, ErrorTypes.PAUSE_SAVE_FAILED);

    expect(JSON.parse(stored)).toEqual({
      type: ErrorTypes.HOST_ERROR,
      code: ErrorTypes.PAUSE_SAVE_FAILED,
      message: sentence,
    });
    expect(getPlainErrorText(stored)).toBe(sentence);
  });

  it('omits code when none is provided', () => {
    const sentence = 'Project context changed before approval could be resumed';
    const stored = markChatSentence(sentence);

    expect(JSON.parse(stored)).toEqual({
      type: ErrorTypes.HOST_ERROR,
      message: sentence,
    });
    expect(getPlainErrorText(stored)).toBe(sentence);
  });
});
