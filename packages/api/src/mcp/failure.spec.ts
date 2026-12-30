import type { ParsedServerConfig } from './types';
import { MCPAuthenticationRejectedError } from './errors';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { toMCPToolCallError } from './failure';

const plain: ParsedServerConfig = {
  type: 'streamable-http',
  url: 'https://mcp.example.com',
  requiresOAuth: false,
};
const obo: ParsedServerConfig = { ...plain, obo: { scopes: 'api://server/.default' } };
const oauth: ParsedServerConfig = { ...plain, requiresOAuth: true };
const refused = new Error('Non-200 status code (401)');
const told = (error: unknown, serverConfig?: ParsedServerConfig) =>
  toMCPToolCallError({ error, serverConfig, toolName: 'find', serverName: 'files' });

it.each([
  ['a server with OAuth', oauth, /OAuth authentication required\. Please check the server logs/],
  ['a server nobody signs in to', plain, /MCP OAuth is not configured for this server/],
  ['a server with obo', obo, /did not accept the sign-in of this person.*`obo` settings/],
  ['an unknown server', undefined, /OAuth authentication required/],
])('names a refused sign-in for %s', (_case, config, sentence) => {
  expect(told(refused, config)).toMatchObject({ message: expect.stringMatching(sentence) });
});

it('sends nobody to an authorization page that a server with obo does not have', () => {
  const failure = new Error('Your authentication expired. Please sign in again.');
  expect(told(failure, obo)).toMatchObject({
    message: `[MCP][files][find] tool call failed: ${failure.message}`,
  });
  expect(String(told(refused, obo))).not.toMatch(/OAuth|URL/);
});

it.each([
  new MCPAuthenticationRejectedError('files', false),
  new OpenIDReauthRequiredError('Sign in again'),
])('keeps an error that already has a text for the agent', (error) => {
  expect(told(error, obo)).toBe(error);
});

it('keeps the text of any other failure', () => {
  expect(told(new Error('no such file'), obo)).toMatchObject({
    message: '[MCP][files][find] tool call failed: no such file',
  });
  expect(told({}, plain)).toMatchObject({ message: '[MCP][files][find] tool call failed.' });
});
