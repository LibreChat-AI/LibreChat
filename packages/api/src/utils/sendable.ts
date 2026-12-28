/** Kept free of imports: the start-up credentials entry loads this before anything else. */

// eslint-disable-next-line no-control-regex
const HEADER_CONTROLS = /[\u0000-\u0008\u000A-\u001F\u007F]/g;

/** A header value holds no line break or other control character; tabs stay. */
export function toHeaderText(value: string): string {
  return value.replace(HEADER_CONTROLS, '');
}

/** Read by a client library itself and put into a request header. */
const CLIENT_VARIABLES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_ENVIRONMENT_KEY',
  'ANTHROPIC_WORKSPACE_ID',
  'AWS_ACCESS_KEY_ID',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_SESSION_TOKEN',
  'AZURE_OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'MISTRAL_API_KEY',
  'OPENAI_ADMIN_KEY',
  'OPENAI_API_KEY',
  'OPENAI_ORGANIZATION',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'XAI_API_KEY',
];

/** These hold one `Name: value` header a line, so the breaks between the lines stay. */
const CLIENT_HEADER_LISTS = ['ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_CUSTOM_HEADERS'];

function toHeaderLines(value: string): string {
  return value
    .split(/(\r?\n)/)
    .map((part, index) => (index % 2 === 0 ? toHeaderText(part) : part))
    .join('');
}

/**
 * Makes the variables the client libraries read sendable, before any client is made.
 * One that is left blank is removed.
 */
export function cleanClientVariables(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of [...CLIENT_VARIABLES, ...CLIENT_HEADER_LISTS]) {
    const value = env[name];
    if (value === undefined) {
      continue;
    }
    const sent = CLIENT_HEADER_LISTS.includes(name) ? toHeaderLines(value) : toHeaderText(value);
    if (sent === value) {
      continue;
    }
    if (sent.trim() === '') {
      delete env[name];
      continue;
    }
    env[name] = sent;
  }
}
