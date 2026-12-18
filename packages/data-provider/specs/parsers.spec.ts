import {
  parseConvo,
  getSpeechText,
  parseTextParts,
  parseThinkingContent,
  parseCompactConvo,
  replaceSpecialVars,
  isLibreChatUserVar,
  extractResolvedUserVarValues,
  getEphemeralSender,
  getResponseSender,
  isConfiguredSender,
  encodeEphemeralAgentId,
  parseEphemeralAgentId,
} from '../src/parsers';
import { specialVariables } from '../src/config';
import { EModelEndpoint, Providers } from '../src/schemas';
import { ContentTypes } from '../src/types/runs';
import type { TMessageContentParts } from '../src/types/content';
import type { TUser, TConversation } from '../src/types';

// Mock dayjs module with consistent date/time values regardless of environment
jest.mock('dayjs', () => {
  const mockDayjs = (input?: unknown) => ({
    format: (format: string) => {
      if (input === '2023-12-31T23:59:58.000Z') {
        if (format === 'YYYY-MM-DD') {
          return '2023-12-31';
        }
        if (format === 'YYYY-MM-DD HH:mm:ss Z') {
          return '2023-12-31 23:59:58 +00:00';
        }
        if (format === 'dddd') {
          return 'Sunday';
        }
      }
      if (format === 'YYYY-MM-DD') {
        return '2024-04-29';
      }
      if (format === 'YYYY-MM-DD HH:mm:ss Z') {
        return '2024-04-29 12:34:56 -04:00';
      }
      if (format === 'dddd') {
        return 'Monday';
      }
      throw new Error(
        `Unhandled dayjs().format() call in mock: "${format}". Update the mock in parsers.spec.ts`,
      );
    },
    toISOString: () =>
      input === '2023-12-31T23:59:58.000Z'
        ? '2023-12-31T23:59:58.000Z'
        : '2024-04-29T16:34:56.000Z',
  });

  mockDayjs.extend = jest.fn();

  return mockDayjs;
});

describe('replaceSpecialVars', () => {
  // Create a partial user object for testing
  const mockUser = {
    name: 'Test User',
    id: 'user123',
  } as TUser;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('should return the original text if text is empty', () => {
    expect(replaceSpecialVars({ text: '' })).toBe('');
    expect(replaceSpecialVars({ text: null as unknown as string })).toBe(null);
    expect(replaceSpecialVars({ text: undefined as unknown as string })).toBe(undefined);
  });

  test('should replace {{current_date}} with the current date', () => {
    const result = replaceSpecialVars({ text: 'Today is {{current_date}}' });
    expect(result).toBe('Today is 2024-04-29 (Monday)');
  });

  test('should replace {{current_datetime}} with the current datetime', () => {
    const result = replaceSpecialVars({ text: 'Now is {{current_datetime}}' });
    expect(result).toBe('Now is 2024-04-29 12:34:56 -04:00 (Monday)');
  });

  test('should replace {{iso_datetime}} with the ISO datetime', () => {
    const result = replaceSpecialVars({ text: 'ISO time: {{iso_datetime}}' });
    expect(result).toBe('ISO time: 2024-04-29T16:34:56.000Z');
  });

  test('should use supplied anchor time for date variables', () => {
    const result = replaceSpecialVars({
      text: '{{current_date}} | {{current_datetime}} | {{iso_datetime}}',
      now: '2023-12-31T23:59:58.000Z',
    });
    expect(result).toBe(
      '2023-12-31 (Sunday) | 2023-12-31 23:59:58 +00:00 (Sunday) | 2023-12-31T23:59:58.000Z',
    );
  });

  test('should replace special variables with surrounding whitespace', () => {
    const result = replaceSpecialVars({
      text: '{{ current_date }} | {{ current_user }}',
      user: mockUser,
    });

    expect(result).toBe('2024-04-29 (Monday) | Test User');
  });

  test('should replace {{current_user}} with the user name if provided', () => {
    const result = replaceSpecialVars({
      text: 'Hello {{current_user}}!',
      user: mockUser,
    });
    expect(result).toBe('Hello Test User!');
  });

  test('should not replace {{current_user}} if user is not provided', () => {
    const result = replaceSpecialVars({
      text: 'Hello {{current_user}}!',
    });
    expect(result).toBe('Hello {{current_user}}!');
  });

  test('should not replace {{current_user}} if user has no name', () => {
    const result = replaceSpecialVars({
      text: 'Hello {{current_user}}!',
      user: { id: 'user123' } as TUser,
    });
    expect(result).toBe('Hello {{current_user}}!');
  });

  test('should handle multiple replacements in the same text', () => {
    const result = replaceSpecialVars({
      text: 'Hello {{current_user}}! Today is {{current_date}} and the time is {{current_datetime}}. ISO: {{iso_datetime}}',
      user: mockUser,
    });
    expect(result).toBe(
      'Hello Test User! Today is 2024-04-29 (Monday) and the time is 2024-04-29 12:34:56 -04:00 (Monday). ISO: 2024-04-29T16:34:56.000Z',
    );
  });

  test('should be case-insensitive when replacing variables', () => {
    const result = replaceSpecialVars({
      text: 'Date: {{CURRENT_DATE}}, User: {{Current_User}}',
      user: mockUser,
    });
    expect(result).toBe('Date: 2024-04-29 (Monday), User: Test User');
  });

  test('should confirm all specialVariables from config.ts get parsed', () => {
    // Create a text that includes all special variables
    const specialVarsText = Object.keys(specialVariables)
      .map((key) => `{{${key}}}`)
      .join(' ');

    const result = replaceSpecialVars({
      text: specialVarsText,
      user: mockUser,
    });

    // Verify none of the original variable placeholders remain in the result
    Object.keys(specialVariables).forEach((key) => {
      const placeholder = `{{${key}}}`;
      expect(result).not.toContain(placeholder);
    });

    // Verify the expected replacements
    expect(result).toContain('2024-04-29 (Monday)'); // current_date
    expect(result).toContain('2024-04-29 12:34:56 -04:00 (Monday)'); // current_datetime
    expect(result).toContain('2024-04-29T16:34:56.000Z'); // iso_datetime
    expect(result).toContain('Test User'); // current_user
  });

  describe('LIBRECHAT_USER_* placeholders', () => {
    const fullUser = {
      id: 'user-abc-123',
      name: 'Test User',
      username: 'tuser',
      email: 'tuser@example.com',
      role: 'USER',
      provider: 'ldap',
    } as TUser;

    test('expands LIBRECHAT_USER_USERNAME and LIBRECHAT_USER_ID', () => {
      const result = replaceSpecialVars({
        text: 'USERNAME={{LIBRECHAT_USER_USERNAME}} USER_ID={{LIBRECHAT_USER_ID}}',
        user: fullUser,
      });
      expect(result).toBe('USERNAME=tuser USER_ID=user-abc-123');
    });

    test('alongside {{current_date}} (modelSpecs.promptPrefix scenario from #12686)', () => {
      const result = replaceSpecialVars({
        text: [
          'DATE={{current_date}}',
          'USERNAME={{LIBRECHAT_USER_USERNAME}}',
          'USER_ID={{LIBRECHAT_USER_ID}}',
        ].join('\n'),
        user: fullUser,
      });
      expect(result).toBe(
        ['DATE=2024-04-29 (Monday)', 'USERNAME=tuser', 'USER_ID=user-abc-123'].join('\n'),
      );
    });

    test('expands email, role, provider, and name fields', () => {
      const result = replaceSpecialVars({
        text:
          'email={{LIBRECHAT_USER_EMAIL}} role={{LIBRECHAT_USER_ROLE}} ' +
          'provider={{LIBRECHAT_USER_PROVIDER}} name={{LIBRECHAT_USER_NAME}}',
        user: fullUser,
      });
      expect(result).toBe('email=tuser@example.com role=USER provider=ldap name=Test User');
    });

    test('is case-insensitive and tolerates surrounding whitespace', () => {
      const result = replaceSpecialVars({
        text: '{{ librechat_user_username }} / {{LIBRECHAT_USER_username}}',
        user: fullUser,
      });
      expect(result).toBe('tuser / tuser');
    });

    test('leaves placeholder intact when the user field is missing', () => {
      const partialUser = { id: 'u1', name: 'Only Name' } as TUser;
      const result = replaceSpecialVars({
        text: 'u={{LIBRECHAT_USER_USERNAME}} id={{LIBRECHAT_USER_ID}}',
        user: partialUser,
      });
      expect(result).toBe('u={{LIBRECHAT_USER_USERNAME}} id=u1');
    });

    test('leaves placeholders intact when no user is supplied', () => {
      const result = replaceSpecialVars({
        text: '{{LIBRECHAT_USER_USERNAME}} {{LIBRECHAT_USER_ID}}',
      });
      expect(result).toBe('{{LIBRECHAT_USER_USERNAME}} {{LIBRECHAT_USER_ID}}');
    });

    test('does not expand fields outside the allowlist', () => {
      const userWithExtras = {
        id: 'u1',
        name: 'N',
        avatar: 'https://example.com/a.png',
      } as TUser;
      const result = replaceSpecialVars({
        text: '{{LIBRECHAT_USER_AVATAR}} {{LIBRECHAT_USER_PASSWORD}}',
        user: userWithExtras,
      });
      expect(result).toBe('{{LIBRECHAT_USER_AVATAR}} {{LIBRECHAT_USER_PASSWORD}}');
    });

    test('falls back to _id for lean user objects without id', () => {
      expect(
        replaceSpecialVars({
          text: 'id={{LIBRECHAT_USER_ID}}',
          user: { _id: 'mongo-str-1' },
        }),
      ).toBe('id=mongo-str-1');

      expect(
        replaceSpecialVars({
          text: 'id={{LIBRECHAT_USER_ID}}',
          user: { _id: { toString: () => '507f1f77bcf86cd799439011' } },
        }),
      ).toBe('id=507f1f77bcf86cd799439011');

      expect(
        replaceSpecialVars({
          text: 'id={{LIBRECHAT_USER_ID}}',
          user: { id: '', _id: 'mongo-fallback' },
        }),
      ).toBe('id=mongo-fallback');

      expect(
        replaceSpecialVars({
          text: 'id={{LIBRECHAT_USER_ID}}',
          user: { id: 'explicit-id', _id: 'mongo-fallback' },
        }),
      ).toBe('id=explicit-id');

      expect(
        replaceSpecialVars({
          text: 'id={{LIBRECHAT_USER_ID}}',
          user: { _id: {} },
        }),
      ).toBe('id={{LIBRECHAT_USER_ID}}');
    });

    test('performs single-pass expansion so user values cannot expand other placeholders', () => {
      const trickyUser = {
        id: '{{LIBRECHAT_USER_EMAIL}}',
        name: '{{LIBRECHAT_USER_EMAIL}}',
        username: '{{current_date}}',
        email: 'secret@example.com',
      } as TUser;
      const result = replaceSpecialVars({
        text: '{{current_user}} | {{LIBRECHAT_USER_NAME}} | {{LIBRECHAT_USER_ID}} | {{LIBRECHAT_USER_USERNAME}}',
        user: trickyUser,
      });
      expect(result).toBe(
        '{{LIBRECHAT_USER_EMAIL}} | {{LIBRECHAT_USER_EMAIL}} | {{LIBRECHAT_USER_EMAIL}} | {{current_date}}',
      );
    });

    test('inserts dollar-sign replacement sequences literally', () => {
      const dollarUser = {
        id: 'id-$&-$1',
        name: "A $' $$ B",
        username: 'user$`1',
        email: 'cost$$@example.com',
      } as TUser;
      const result = replaceSpecialVars({
        text: '{{current_user}} | {{LIBRECHAT_USER_ID}} | {{LIBRECHAT_USER_USERNAME}} | {{LIBRECHAT_USER_EMAIL}}',
        user: dollarUser,
      });
      expect(result).toBe("A $' $$ B | id-$&-$1 | user$`1 | cost$$@example.com");
    });

    test('leaves placeholder intact for empty string or non-string field values', () => {
      const malformedUser = {
        id: 'u1',
        username: '',
        email: { nested: 'x' } as unknown as string,
      };
      const result = replaceSpecialVars({
        text: '{{LIBRECHAT_USER_ID}} {{LIBRECHAT_USER_USERNAME}} {{LIBRECHAT_USER_EMAIL}}',
        user: malformedUser,
      });
      expect(result).toBe('u1 {{LIBRECHAT_USER_USERNAME}} {{LIBRECHAT_USER_EMAIL}}');
    });
  });

  describe('isLibreChatUserVar and extractResolvedUserVarValues', () => {
    test('identifies allowlisted LIBRECHAT_USER_* variable names', () => {
      expect(isLibreChatUserVar('LIBRECHAT_USER_ID')).toBe(true);
      expect(isLibreChatUserVar(' librechat_user_username ')).toBe(true);
      expect(isLibreChatUserVar('LibreChat_User_Email')).toBe(true);
      expect(isLibreChatUserVar('LIBRECHAT_USER_ROLE')).toBe(true);
      expect(isLibreChatUserVar('LIBRECHAT_USER_PROVIDER')).toBe(true);
      expect(isLibreChatUserVar('LIBRECHAT_USER_NAME')).toBe(true);
      expect(isLibreChatUserVar('LIBRECHAT_USER_PASSWORD')).toBe(false);
      expect(isLibreChatUserVar('LIBRECHAT_USER_AVATAR')).toBe(false);
      expect(isLibreChatUserVar('LIBRECHAT_USER_USERNAME:a|b')).toBe(false);
      expect(isLibreChatUserVar('current_user')).toBe(false);
    });

    test('extracts distinct substituted user values without static text or unreferenced fields', () => {
      const user = {
        _id: 'uid-99',
        name: 'Ada',
        username: 'ada',
        email: 'ada@example.com',
        role: 'ADMIN',
      };
      expect(
        extractResolvedUserVarValues({
          text: 'Static BLOCK-STATIC {{current_user}} {{LIBRECHAT_USER_NAME}} {{LIBRECHAT_USER_EMAIL}} {{LIBRECHAT_USER_ID}} {{LIBRECHAT_USER_PASSWORD}}',
          user,
        }),
      ).toEqual(['Ada', 'ada@example.com', 'uid-99']);

      expect(extractResolvedUserVarValues({ text: 'No placeholders', user })).toEqual([]);
      expect(extractResolvedUserVarValues({ text: '{{LIBRECHAT_USER_ID}}', user: null })).toEqual(
        [],
      );
    });
  });
});

describe('parseCompactConvo', () => {
  describe('iconURL security sanitization', () => {
    test('should strip iconURL from OpenAI endpoint conversation input', () => {
      const maliciousIconURL = 'https://evil-tracker.example.com/pixel.png?user=victim';
      const conversation: Partial<TConversation> = {
        model: 'gpt-4',
        iconURL: maliciousIconURL,
        endpoint: EModelEndpoint.openAI,
      };

      const result = parseCompactConvo({
        endpoint: EModelEndpoint.openAI,
        conversation,
      });

      expect(result).not.toBeNull();
      expect(result?.['iconURL']).toBeUndefined();
      expect(result?.model).toBe('gpt-4');
    });

    test('should strip iconURL from agents endpoint conversation input', () => {
      const maliciousIconURL = 'https://evil-tracker.example.com/pixel.png';
      const conversation: Partial<TConversation> = {
        agent_id: 'agent_123',
        iconURL: maliciousIconURL,
        endpoint: EModelEndpoint.agents,
      };

      const result = parseCompactConvo({
        endpoint: EModelEndpoint.agents,
        conversation,
      });

      expect(result).not.toBeNull();
      expect(result?.['iconURL']).toBeUndefined();
      expect(result?.agent_id).toBe('agent_123');
    });

    test('should strip iconURL from anthropic endpoint conversation input', () => {
      const maliciousIconURL = 'https://tracker.malicious.com/beacon.gif';
      const conversation: Partial<TConversation> = {
        model: 'claude-3-opus',
        iconURL: maliciousIconURL,
        endpoint: EModelEndpoint.anthropic,
      };

      const result = parseCompactConvo({
        endpoint: EModelEndpoint.anthropic,
        conversation,
      });

      expect(result).not.toBeNull();
      expect(result?.['iconURL']).toBeUndefined();
      expect(result?.model).toBe('claude-3-opus');
    });

    test('should strip iconURL from google endpoint conversation input', () => {
      const maliciousIconURL = 'https://tracking.example.com/spy.png';
      const conversation: Partial<TConversation> = {
        model: 'gemini-pro',
        iconURL: maliciousIconURL,
        endpoint: EModelEndpoint.google,
      };

      const result = parseCompactConvo({
        endpoint: EModelEndpoint.google,
        conversation,
      });

      expect(result).not.toBeNull();
      expect(result?.['iconURL']).toBeUndefined();
      expect(result?.model).toBe('gemini-pro');
    });

    test('should preserve other conversation properties while stripping iconURL', () => {
      const conversation: Partial<TConversation> = {
        model: 'gpt-4',
        iconURL: 'https://malicious.com/track.png',
        endpoint: EModelEndpoint.openAI,
        temperature: 0.7,
        top_p: 0.9,
        promptPrefix: 'You are a helpful assistant.',
        maxContextTokens: 4000,
      };

      const result = parseCompactConvo({
        endpoint: EModelEndpoint.openAI,
        conversation,
      });

      expect(result).not.toBeNull();
      expect(result?.['iconURL']).toBeUndefined();
      expect(result?.model).toBe('gpt-4');
      expect(result?.temperature).toBe(0.7);
      expect(result?.top_p).toBe(0.9);
      expect(result?.promptPrefix).toBe('You are a helpful assistant.');
      expect(result?.maxContextTokens).toBe(4000);
    });

    test('should handle conversation without iconURL (no error)', () => {
      const conversation: Partial<TConversation> = {
        model: 'gpt-4',
        endpoint: EModelEndpoint.openAI,
      };

      const result = parseCompactConvo({
        endpoint: EModelEndpoint.openAI,
        conversation,
      });

      expect(result).not.toBeNull();
      expect(result?.['iconURL']).toBeUndefined();
      expect(result?.model).toBe('gpt-4');
    });
  });
});

describe('parseConvo - defaultParamsEndpoint', () => {
  test('should strip maxOutputTokens for custom endpoint without defaultParamsEndpoint', () => {
    const conversation: Partial<TConversation> = {
      model: 'anthropic/claude-opus-4.5',
      temperature: 0.7,
      maxOutputTokens: 8192,
      maxContextTokens: 50000,
    };

    const result = parseConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
    });

    expect(result).not.toBeNull();
    expect(result?.temperature).toBe(0.7);
    expect(result?.maxContextTokens).toBe(50000);
    expect(result?.maxOutputTokens).toBeUndefined();
  });

  test('should preserve maxOutputTokens when defaultParamsEndpoint is anthropic', () => {
    const conversation: Partial<TConversation> = {
      model: 'anthropic/claude-opus-4.5',
      temperature: 0.7,
      maxOutputTokens: 8192,
      topP: 0.9,
      topK: 40,
      maxContextTokens: 50000,
    };

    const result = parseConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
      defaultParamsEndpoint: EModelEndpoint.anthropic,
    });

    expect(result).not.toBeNull();
    expect(result?.model).toBe('anthropic/claude-opus-4.5');
    expect(result?.temperature).toBe(0.7);
    expect(result?.maxOutputTokens).toBe(8192);
    expect(result?.topP).toBe(0.9);
    expect(result?.topK).toBe(40);
    expect(result?.maxContextTokens).toBe(50000);
  });

  test('should strip OpenAI-specific fields when defaultParamsEndpoint is anthropic', () => {
    const conversation: Partial<TConversation> = {
      model: 'anthropic/claude-opus-4.5',
      temperature: 0.7,
      max_tokens: 4096,
      top_p: 0.9,
      presence_penalty: 0.5,
      frequency_penalty: 0.3,
    };

    const result = parseConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
      defaultParamsEndpoint: EModelEndpoint.anthropic,
    });

    expect(result).not.toBeNull();
    expect(result?.temperature).toBe(0.7);
    expect(result?.max_tokens).toBeUndefined();
    expect(result?.top_p).toBeUndefined();
    expect(result?.presence_penalty).toBeUndefined();
    expect(result?.frequency_penalty).toBeUndefined();
  });

  test('should preserve max_tokens when defaultParamsEndpoint is not set (OpenAI default)', () => {
    const conversation: Partial<TConversation> = {
      model: 'gpt-4o',
      temperature: 0.7,
      max_tokens: 4096,
      top_p: 0.9,
    };

    const result = parseConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
    });

    expect(result).not.toBeNull();
    expect(result?.max_tokens).toBe(4096);
    expect(result?.top_p).toBe(0.9);
  });

  test('should preserve Google-specific fields when defaultParamsEndpoint is google', () => {
    const conversation: Partial<TConversation> = {
      model: 'gemini-pro',
      temperature: 0.7,
      maxOutputTokens: 8192,
      topP: 0.9,
      topK: 40,
    };

    const result = parseConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
      defaultParamsEndpoint: EModelEndpoint.google,
    });

    expect(result).not.toBeNull();
    expect(result?.maxOutputTokens).toBe(8192);
    expect(result?.topP).toBe(0.9);
    expect(result?.topK).toBe(40);
  });

  test('should preserve promptCache when defaultParamsEndpoint is openrouter', () => {
    const conversation: Partial<TConversation> = {
      model: 'anthropic/claude-sonnet-4.6',
      temperature: 0.7,
      max_tokens: 8192,
      promptCache: true,
    };

    const result = parseConvo({
      endpoint: 'OpenRouter' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
      defaultParamsEndpoint: Providers.OPENROUTER,
    });

    expect(result).not.toBeNull();
    expect(result?.max_tokens).toBe(8192);
    expect(result?.promptCache).toBe(true);
  });

  test('should not strip fields from non-custom endpoints that already have a schema', () => {
    const conversation: Partial<TConversation> = {
      model: 'gpt-4o',
      temperature: 0.7,
      max_tokens: 4096,
      top_p: 0.9,
    };

    const result = parseConvo({
      endpoint: EModelEndpoint.openAI,
      conversation,
      defaultParamsEndpoint: EModelEndpoint.anthropic,
    });

    expect(result).not.toBeNull();
    expect(result?.max_tokens).toBe(4096);
    expect(result?.top_p).toBe(0.9);
  });

  test('should not carry bedrock region to custom endpoint without defaultParamsEndpoint', () => {
    const conversation: Partial<TConversation> = {
      model: 'gpt-4o',
      temperature: 0.7,
      region: 'us-east-1',
    };

    const result = parseConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
    });

    expect(result).not.toBeNull();
    expect(result?.temperature).toBe(0.7);
    expect(result?.region).toBeUndefined();
  });

  test('should fall back to endpointType schema when defaultParamsEndpoint is invalid', () => {
    const conversation: Partial<TConversation> = {
      model: 'gpt-4o',
      temperature: 0.7,
      max_tokens: 4096,
      maxOutputTokens: 8192,
    };

    const result = parseConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
      defaultParamsEndpoint: 'nonexistent_endpoint',
    });

    expect(result).not.toBeNull();
    expect(result?.max_tokens).toBe(4096);
    expect(result?.maxOutputTokens).toBeUndefined();
  });
});

describe('parseCompactConvo - defaultParamsEndpoint', () => {
  test('should strip maxOutputTokens for custom endpoint without defaultParamsEndpoint', () => {
    const conversation: Partial<TConversation> = {
      model: 'anthropic/claude-opus-4.5',
      temperature: 0.7,
      maxOutputTokens: 8192,
    };

    const result = parseCompactConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
    });

    expect(result).not.toBeNull();
    expect(result?.temperature).toBe(0.7);
    expect(result?.maxOutputTokens).toBeUndefined();
  });

  test('should preserve maxOutputTokens when defaultParamsEndpoint is anthropic', () => {
    const conversation: Partial<TConversation> = {
      model: 'anthropic/claude-opus-4.5',
      temperature: 0.7,
      maxOutputTokens: 8192,
      topP: 0.9,
      maxContextTokens: 50000,
    };

    const result = parseCompactConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
      defaultParamsEndpoint: EModelEndpoint.anthropic,
    });

    expect(result).not.toBeNull();
    expect(result?.maxOutputTokens).toBe(8192);
    expect(result?.topP).toBe(0.9);
    expect(result?.maxContextTokens).toBe(50000);
  });

  test('should strip iconURL even when defaultParamsEndpoint is set', () => {
    const conversation: Partial<TConversation> = {
      model: 'anthropic/claude-opus-4.5',
      iconURL: 'https://malicious.com/track.png',
      maxOutputTokens: 8192,
    };

    const result = parseCompactConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
      defaultParamsEndpoint: EModelEndpoint.anthropic,
    });

    expect(result).not.toBeNull();
    expect(result?.['iconURL']).toBeUndefined();
    expect(result?.maxOutputTokens).toBe(8192);
  });

  test('should preserve promptCache when compacting OpenRouter custom endpoints', () => {
    const conversation: Partial<TConversation> = {
      model: 'anthropic/claude-sonnet-4.6',
      promptCache: true,
      iconURL: 'https://example.com/icon.png',
    };

    const result = parseCompactConvo({
      endpoint: 'OpenRouter' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
      defaultParamsEndpoint: Providers.OPENROUTER,
    });

    expect(result).not.toBeNull();
    expect(result?.promptCache).toBe(true);
    expect(result?.['iconURL']).toBeUndefined();
  });

  test('should fall back to endpointType when defaultParamsEndpoint is null', () => {
    const conversation: Partial<TConversation> = {
      model: 'gpt-4o',
      max_tokens: 4096,
      maxOutputTokens: 8192,
    };

    const result = parseCompactConvo({
      endpoint: 'MyCustomEndpoint' as EModelEndpoint,
      endpointType: EModelEndpoint.custom,
      conversation,
      defaultParamsEndpoint: null,
    });

    expect(result).not.toBeNull();
    expect(result?.max_tokens).toBe(4096);
    expect(result?.maxOutputTokens).toBeUndefined();
  });
});

describe('getSpeechText', () => {
  test('speaks text parts and skips think parts', () => {
    const content: TMessageContentParts[] = [
      { type: ContentTypes.THINK, think: 'internal reasoning' },
      { type: ContentTypes.TEXT, text: 'First.' },
      { type: ContentTypes.THINK, think: 'more reasoning' },
      { type: ContentTypes.TEXT, text: 'Second.' },
    ];
    expect(getSpeechText({ content, text: 'ignored' })).toBe('First. Second.');
  });

  test('is empty for a response that only reasoned', () => {
    const content: TMessageContentParts[] = [{ type: ContentTypes.THINK, think: 'reasoning' }];
    expect(getSpeechText({ content })).toBe('');
  });

  test('never speaks steer parts', () => {
    const content: TMessageContentParts[] = [
      { type: ContentTypes.STEER, steer: 'user words' } as TMessageContentParts,
      { type: ContentTypes.TEXT, text: 'answer' },
    ];
    expect(getSpeechText({ content })).toBe('answer');
  });

  test('falls back to plain text when there are no content parts', () => {
    expect(getSpeechText({ content: [], text: 'plain answer' })).toBe('plain answer');
    expect(getSpeechText({ text: 'plain answer' })).toBe('plain answer');
    expect(getSpeechText({ content: null, text: null })).toBe('');
  });

  test('speaks string content, as imported messages may carry it', () => {
    const content = ':::thinking\nWork it out.\n:::\nThe answer is 4.';
    expect(getSpeechText({ content, text: '' })).toBe('The answer is 4.');
  });

  test('falls back to text when string content is empty', () => {
    expect(getSpeechText({ content: '', text: 'stored answer' })).toBe('stored answer');
  });

  test('strips a legacy thinking block from plain text', () => {
    const text = ':::thinking\nWork it out.\n:::\nThe answer is 4.';
    expect(getSpeechText({ text })).toBe('The answer is 4.');
  });

  test('speaks a repeated thinking block, which the message view shows as answer text', () => {
    const text = ':::thinking\na\n:::\nAnswer 1\n:::thinking\nb\n:::\nAnswer 2';
    expect(getSpeechText({ text })).toBe(parseThinkingContent(text).regularContent);
    expect(getSpeechText({ text })).toBe('Answer 1\n:::thinking\nb\n:::\nAnswer 2');
  });

  test('trims structured answers so whitespace alone is not speakable', () => {
    const content: TMessageContentParts[] = [
      { type: ContentTypes.THINK, think: 'reasoning' },
      { type: ContentTypes.TEXT, text: '\n' },
    ];
    expect(getSpeechText({ content })).toBe('');
  });

  test('speaks an unmatched marker, which the UI shows as answer text', () => {
    const text = 'Wrap reasoning in a :::thinking block.';
    expect(getSpeechText({ text })).toBe(text);
  });

  test('keeps plain text that merely uses colons', () => {
    expect(getSpeechText({ text: 'Ratio is 3:1 ::: done' })).toBe('Ratio is 3:1 ::: done');
  });
});

describe('parseTextParts', () => {
  test('should concatenate text parts', () => {
    const parts: TMessageContentParts[] = [
      { type: ContentTypes.TEXT, text: 'Hello' },
      { type: ContentTypes.TEXT, text: 'World' },
    ];
    expect(parseTextParts(parts)).toBe('Hello World');
  });

  test('should handle text parts with object-style text values', () => {
    const parts: TMessageContentParts[] = [
      { type: ContentTypes.TEXT, text: { value: 'structured text' } },
    ];
    expect(parseTextParts(parts)).toBe('structured text');
  });

  test('should include think parts by default', () => {
    const parts: TMessageContentParts[] = [
      { type: ContentTypes.TEXT, text: 'Answer:' },
      { type: ContentTypes.THINK, think: 'reasoning step' },
    ];
    expect(parseTextParts(parts)).toBe('Answer: reasoning step');
  });

  test('should skip think parts when skipReasoning is true', () => {
    const parts: TMessageContentParts[] = [
      { type: ContentTypes.THINK, think: 'internal reasoning' },
      { type: ContentTypes.TEXT, text: 'visible answer' },
    ];
    expect(parseTextParts(parts, true)).toBe('visible answer');
  });

  test('should skip non-text/think part types', () => {
    const parts: TMessageContentParts[] = [
      { type: ContentTypes.TEXT, text: 'before' },
      { type: ContentTypes.IMAGE_FILE } as TMessageContentParts,
      { type: ContentTypes.TEXT, text: 'after' },
    ];
    expect(parseTextParts(parts)).toBe('before after');
  });

  test('should handle undefined elements in the content parts array', () => {
    const parts: Array<TMessageContentParts | undefined> = [
      { type: ContentTypes.TEXT, text: 'first' },
      undefined,
      { type: ContentTypes.TEXT, text: 'third' },
    ];
    expect(parseTextParts(parts)).toBe('first third');
  });

  test('should handle multiple consecutive undefined elements', () => {
    const parts: Array<TMessageContentParts | undefined> = [
      undefined,
      undefined,
      { type: ContentTypes.TEXT, text: 'only text' },
      undefined,
    ];
    expect(parseTextParts(parts)).toBe('only text');
  });

  test('should handle an array of all undefined elements', () => {
    const parts: Array<TMessageContentParts | undefined> = [undefined, undefined, undefined];
    expect(parseTextParts(parts)).toBe('');
  });

  test('should handle parts with missing type property', () => {
    const parts: Array<TMessageContentParts | undefined> = [
      { text: 'no type field' } as unknown as TMessageContentParts,
      { type: ContentTypes.TEXT, text: 'valid' },
    ];
    expect(parseTextParts(parts)).toBe('valid');
  });

  test('should return empty string for empty array', () => {
    expect(parseTextParts([])).toBe('');
  });

  test('should not add extra spaces when parts already have spacing', () => {
    const parts: TMessageContentParts[] = [
      { type: ContentTypes.TEXT, text: 'Hello ' },
      { type: ContentTypes.TEXT, text: 'World' },
    ];
    expect(parseTextParts(parts)).toBe('Hello World');
  });

  test('should exclude steer parts by default (generic extraction must not speak user words)', () => {
    const parts: TMessageContentParts[] = [
      { type: ContentTypes.TEXT, text: 'assistant output' },
      { type: ContentTypes.STEER, steer: 'user mid-run words' },
      { type: ContentTypes.TEXT, text: 'more output' },
    ];
    expect(parseTextParts(parts)).toBe('assistant output more output');
  });

  test('should include steer parts when includeSteer is set', () => {
    const parts: TMessageContentParts[] = [
      { type: ContentTypes.TEXT, text: 'assistant output' },
      { type: ContentTypes.STEER, steer: 'user mid-run words' },
    ];
    expect(parseTextParts(parts, false, { includeSteer: true })).toBe(
      'assistant output user mid-run words',
    );
  });

  test('should combine includeSteer with skipReasoning', () => {
    const parts: TMessageContentParts[] = [
      { type: ContentTypes.THINK, think: 'internal reasoning' },
      { type: ContentTypes.TEXT, text: 'visible answer' },
      { type: ContentTypes.STEER, steer: 'steered words' },
    ];
    expect(parseTextParts(parts, true, { includeSteer: true })).toBe(
      'visible answer steered words',
    );
  });
});

describe('encodeEphemeralAgentId / parseEphemeralAgentId', () => {
  test('round-trips endpoint and model without a sender', () => {
    const id = encodeEphemeralAgentId({ endpoint: 'openAI', model: 'gpt-4o' });
    expect(id).toBe('openAI__gpt-4o');
    expect(parseEphemeralAgentId(id)).toEqual({
      endpoint: 'openAI',
      model: 'gpt-4o',
      sender: undefined,
      index: undefined,
    });
  });

  test('round-trips a sender', () => {
    const id = encodeEphemeralAgentId({
      endpoint: 'Together AI',
      model: 'Qwen/Qwen2.5-72B-Instruct',
      sender: 'Fast Qwen',
    });
    expect(id).toBe('Together AI__Qwen/Qwen2.5-72B-Instruct___Fast Qwen');
    expect(parseEphemeralAgentId(id)?.sender).toBe('Fast Qwen');
    expect(parseEphemeralAgentId(id)?.model).toBe('Qwen/Qwen2.5-72B-Instruct');
  });

  test('round-trips a sender alongside an index suffix', () => {
    const id = encodeEphemeralAgentId({
      endpoint: 'openAI',
      model: 'gpt-4o',
      sender: 'GPT-4o',
      index: 1,
    });
    expect(id).toBe('openAI__gpt-4o___GPT-4o____1');
    expect(parseEphemeralAgentId(id)).toEqual({
      endpoint: 'openAI',
      model: 'gpt-4o',
      sender: 'GPT-4o',
      index: 1,
    });
  });

  test('omits the sender segment for an empty sender, parsing back to undefined', () => {
    const id = encodeEphemeralAgentId({ endpoint: 'openAI', model: 'gpt-4o', sender: '' });
    expect(id).toBe('openAI__gpt-4o');
    expect(parseEphemeralAgentId(id)?.sender).toBeUndefined();
  });

  test('restores colons in the endpoint, model, and sender', () => {
    const id = encodeEphemeralAgentId({
      endpoint: 'custom',
      model: 'claude-3:opus',
      sender: 'Label:With:Colons',
    });
    expect(parseEphemeralAgentId(id)).toEqual({
      endpoint: 'custom',
      model: 'claude-3:opus',
      sender: 'Label:With:Colons',
      index: undefined,
    });
  });

  test('returns undefined for ids without the ephemeral format', () => {
    expect(parseEphemeralAgentId('agent_abc123')).toBeUndefined();
  });

  test('round-trips senders containing underscores, colons, and escape-like sequences', () => {
    const cases = [
      'Research_Agent',
      'my__bot',
      'A___B',
      'v2____3',
      '_1',
      '_leading',
      'trailing_',
      '_',
      'a:_b',
      'a_:b',
      ':colon:',
      'a::1',
      '100%__50%5F%3A%25',
      'Literal %3A',
    ];

    for (const sender of cases) {
      const id = encodeEphemeralAgentId({ endpoint: 'openAI', model: 'gpt-4o', sender });
      expect(id).not.toContain(':');
      expect(id).not.toContain('____');
      expect(parseEphemeralAgentId(id)).toEqual({
        endpoint: 'openAI',
        model: 'gpt-4o',
        sender,
        index: undefined,
      });

      const indexedId = encodeEphemeralAgentId({
        endpoint: 'openAI',
        model: 'gpt-4o',
        sender,
        index: 1,
      });
      expect(indexedId).not.toContain(':');
      expect(parseEphemeralAgentId(indexedId)).toEqual({
        endpoint: 'openAI',
        model: 'gpt-4o',
        sender,
        index: 1,
      });
    }
  });

  test('round-trips endpoints and models containing underscores, colons, and version prefix', () => {
    const id = encodeEphemeralAgentId({
      endpoint: '__v2__custom:eu_1_',
      model: '_model__v2:latest_',
      sender: 'My__Bot %3A %5F %25',
      index: 2,
    });
    expect(id).not.toContain(':');
    expect(parseEphemeralAgentId(id)).toEqual({
      endpoint: '__v2__custom:eu_1_',
      model: '_model__v2:latest_',
      sender: 'My__Bot %3A %5F %25',
      index: 2,
    });

    const colonModelWithPercentSender = encodeEphemeralAgentId({
      endpoint: 'ollama',
      model: 'llama3:latest',
      sender: 'Literal %3A',
    });
    expect(parseEphemeralAgentId(colonModelWithPercentSender)).toEqual({
      endpoint: 'ollama',
      model: 'llama3:latest',
      sender: 'Literal %3A',
      index: undefined,
    });
  });

  test('remains compatible with already-stored legacy ephemeral IDs including literal percent escapes', () => {
    expect(parseEphemeralAgentId('custom__claude-3__opus___Label__With__Colons')).toEqual({
      endpoint: 'custom',
      model: 'claude-3:opus',
      sender: 'Label:With:Colons',
      index: undefined,
    });
    expect(parseEphemeralAgentId('Claude__claude-sonnet-5___Research_Agent____1')).toEqual({
      endpoint: 'Claude',
      model: 'claude-sonnet-5',
      sender: 'Research_Agent',
      index: 1,
    });
    expect(parseEphemeralAgentId('openAI__gpt-4o___Literal %3A')).toEqual({
      endpoint: 'openAI',
      model: 'gpt-4o',
      sender: 'Literal %3A',
      index: undefined,
    });
    expect(parseEphemeralAgentId('custom%5Fep__model%3Av1___100%25 %5F %3A')).toEqual({
      endpoint: 'custom%5Fep',
      model: 'model%3Av1',
      sender: '100%25 %5F %3A',
      index: undefined,
    });
    expect(parseEphemeralAgentId('~v2~custom__gpt-4o')).toEqual({
      endpoint: '~v2~custom',
      model: 'gpt-4o',
      sender: undefined,
      index: undefined,
    });
    expect(parseEphemeralAgentId('openAI__gpt-4o___v2____1b')).toEqual({
      endpoint: 'openAI',
      model: 'gpt-4o',
      sender: 'v2::1b',
      index: undefined,
    });
    expect(parseEphemeralAgentId('__v2__openAI__extra__segment')).toBeUndefined();
    expect(parseEphemeralAgentId('__v2__')).toBeUndefined();
    expect(parseEphemeralAgentId('__v2__openAI')).toBeUndefined();
  });
});

describe('getEphemeralSender', () => {
  test('prefers modelLabel over the spec and endpoint labels', () => {
    expect(
      getEphemeralSender({
        modelLabel: 'My Label',
        specLabel: 'Spec Label',
        modelDisplayLabel: 'Endpoint Label',
      }),
    ).toBe('My Label');
  });

  test('falls back to the spec label, then the endpoint display label', () => {
    expect(
      getEphemeralSender({ specLabel: 'Spec Label', modelDisplayLabel: 'Endpoint Label' }),
    ).toBe('Spec Label');
    expect(getEphemeralSender({ modelDisplayLabel: 'Endpoint Label' })).toBe('Endpoint Label');
  });

  test('returns an empty string when no label is set', () => {
    expect(getEphemeralSender({})).toBe('');
    expect(getEphemeralSender({ modelLabel: null, specLabel: null, modelDisplayLabel: null })).toBe(
      '',
    );
  });

  /** `??` chain: an empty-string label short-circuits, preserving the exact
   *  pre-consolidation behavior of every call site. */
  test('an empty-string modelLabel short-circuits the chain', () => {
    expect(getEphemeralSender({ modelLabel: '', specLabel: 'Spec Label' })).toBe('');
  });

  test('resolves a localized specLabel object deterministically and falls back when empty', () => {
    expect(
      getEphemeralSender({
        specLabel: { de: 'Schnell', en: 'Fast Model' },
        modelDisplayLabel: 'Endpoint Label',
      }),
    ).toBe('Fast Model');
    expect(
      getEphemeralSender({
        specLabel: { de: 'Schnell', en: 'Fast Model' },
        modelDisplayLabel: 'Endpoint Label',
        lang: 'de-DE',
      }),
    ).toBe('Schnell');
    expect(
      getEphemeralSender({
        specLabel: { de: 'Schnell' },
        modelDisplayLabel: 'Endpoint Label',
      }),
    ).toBe('Schnell');
    expect(
      getEphemeralSender({
        specLabel: {},
        modelDisplayLabel: 'Endpoint Label',
      }),
    ).toBe('Endpoint Label');
    expect(
      getEphemeralSender({
        modelLabel: 'Custom Label',
        specLabel: { en: 'Fast Model', de: 'Schnell' },
      }),
    ).toBe('Custom Label');
  });
});

describe('isConfiguredSender', () => {
  const gptSender = getResponseSender({ endpoint: EModelEndpoint.openAI, model: 'gpt-4o' });

  test('is false without a sender to judge', () => {
    expect(isConfiguredSender({ endpoint: EModelEndpoint.openAI, model: 'gpt-4o' })).toBe(false);
    expect(isConfiguredSender({ sender: '', endpoint: EModelEndpoint.openAI })).toBe(false);
  });

  test('is false for the model-derived name the endpoint produces', () => {
    expect(
      isConfiguredSender({ sender: gptSender, endpoint: EModelEndpoint.openAI, model: 'gpt-4o' }),
    ).toBe(false);
    expect(
      isConfiguredSender({
        sender: 'Claude',
        endpoint: EModelEndpoint.anthropic,
        model: 'claude-5',
      }),
    ).toBe(false);
    expect(
      isConfiguredSender({ sender: 'Gemini', endpoint: EModelEndpoint.google, model: 'gemini-3' }),
    ).toBe(false);
  });

  test('is true for a label standing in for the model', () => {
    expect(
      isConfiguredSender({ sender: 'Acme', endpoint: EModelEndpoint.openAI, model: 'gpt-4o' }),
    ).toBe(true);
    expect(
      isConfiguredSender({ sender: 'Acme', endpoint: EModelEndpoint.anthropic, model: 'claude-5' }),
    ).toBe(true);
  });

  /* An endpoint that ignores the label writes the model-derived name as the sender, so
     equality settles the gating without listing which endpoints honour what. */
  test('follows the sender an endpoint actually wrote', () => {
    const chatGptLabel = 'Acme';
    const openAI = { endpoint: EModelEndpoint.openAI, model: 'gpt-4o', chatGptLabel };
    const anthropic = { endpoint: EModelEndpoint.anthropic, model: 'claude-5', chatGptLabel };

    expect(isConfiguredSender({ ...openAI, sender: getResponseSender(openAI) })).toBe(true);
    expect(isConfiguredSender({ ...anthropic, sender: getResponseSender(anthropic) })).toBe(false);
  });

  /* A custom endpoint's `endpoint` is its own configured name, and `getResponseSender`
     reaches its heuristics only through `endpointType`. */
  test('reads an unrecognized endpoint as a custom one', () => {
    expect(
      isConfiguredSender({ sender: gptSender, endpoint: 'Together AI', model: 'gpt-4o' }),
    ).toBe(false);
    expect(
      isConfiguredSender({ sender: 'Together', endpoint: 'Together AI', model: 'gpt-4o' }),
    ).toBe(true);
  });

  test('uses the authored name for an Agent or a retired conversation', () => {
    expect(isConfiguredSender({ sender: 'My Agent', endpoint: EModelEndpoint.agents })).toBe(true);
    expect(isConfiguredSender({ sender: 'My Assistant', endpoint: 'assistants' })).toBe(true);
    expect(isConfiguredSender({ endpoint: EModelEndpoint.agents, model: 'gpt-4o' })).toBe(true);
  });

  /* A user turn is headed by the person who wrote it: no model to withhold, and its
     `User` sender would never match a derived name. */
  test('is false for a user turn whatever it carries', () => {
    expect(
      isConfiguredSender({
        sender: 'User',
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        isCreatedByUser: true,
      }),
    ).toBe(false);
    expect(
      isConfiguredSender({
        sender: 'User',
        endpoint: EModelEndpoint.agents,
        isCreatedByUser: true,
      }),
    ).toBe(false);
  });

  /* An endpoint that cannot be named says nothing either way, and reading that silence
     as "configured" would withhold the model from every unlabelled row it reached — one
     such row disables the hover for a whole shared transcript. */
  test('is false when there is no endpoint to derive a name from', () => {
    expect(isConfiguredSender({ sender: 'GPT-4o', model: 'gpt-4o' })).toBe(false);
    expect(isConfiguredSender({ sender: 'Acme', model: 'gpt-4o' })).toBe(false);
  });

  /* The invariant the helper exists to hold: true exactly when the sender the app wrote
     is one of the configured labels rather than a name derived from the model. */
  test('agrees with the sender chain on every label source', () => {
    const cases = [
      { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
      { endpoint: EModelEndpoint.openAI, model: 'gpt-4o', modelLabel: 'Acme' },
      { endpoint: EModelEndpoint.openAI, model: 'gpt-4o', specLabel: 'Acme' },
      { endpoint: EModelEndpoint.openAI, model: 'gpt-4o', modelDisplayLabel: 'Acme' },
      { endpoint: EModelEndpoint.openAI, model: 'gpt-4o', chatGptLabel: 'Acme' },
      { endpoint: EModelEndpoint.anthropic, model: 'claude-5', chatGptLabel: 'Acme' },
      { endpoint: EModelEndpoint.anthropic, model: 'claude-5', modelLabel: 'Acme' },
      { endpoint: 'Together AI', endpointType: EModelEndpoint.custom, model: 'qwen' },
    ];
    for (const endpointOption of cases) {
      const { modelLabel, specLabel, modelDisplayLabel } = endpointOption as Record<string, string>;
      /** Mirrors `resolveSender`: the label chain first, `getResponseSender` behind it. */
      const sender =
        getEphemeralSender({ modelLabel, specLabel, modelDisplayLabel }) ||
        getResponseSender(endpointOption as never);

      expect(isConfiguredSender({ ...(endpointOption as never), sender })).toBe(sender === 'Acme');
    }
  });
});
