import { detectVariables } from './prompts';

describe('detectVariables', () => {
  it('returns false when text contains only built-in special variables', () => {
    expect(detectVariables('Today is {{current_date}} for {{current_user}}')).toBe(false);
    expect(detectVariables('{{ current_datetime }} {{ iso_datetime }}')).toBe(false);
  });

  it('returns false when text contains only allowlisted LIBRECHAT_USER_* placeholders', () => {
    expect(
      detectVariables(
        'User={{LIBRECHAT_USER_USERNAME}} ID={{LIBRECHAT_USER_ID}} Email={{ librechat_user_email }}',
      ),
    ).toBe(false);
    expect(
      detectVariables(
        '{{LIBRECHAT_USER_NAME}} {{LIBRECHAT_USER_PROVIDER}} {{LIBRECHAT_USER_ROLE}}',
      ),
    ).toBe(false);
  });

  it('returns true when custom variables or non-allowlisted placeholders are present', () => {
    expect(detectVariables('Hello {{LIBRECHAT_USER_USERNAME}}, summarize {{topic}}')).toBe(true);
    expect(detectVariables('Secret: {{LIBRECHAT_USER_PASSWORD}}')).toBe(true);
    expect(detectVariables('Pick: {{LIBRECHAT_USER_USERNAME:alice|bob}}')).toBe(true);
  });
});
