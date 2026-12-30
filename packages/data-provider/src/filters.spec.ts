import { RE2JS } from 're2js';
import {
  filtersConfigSchema,
  MESSAGE_FILTER_FIELDS,
  STORED_MESSAGE_FILTER_FIELDS,
  PROMPT_FILTER_FIELDS,
  AGENT_INSTRUCTION_FILTER_FIELDS,
  CONVERSATION_STARTER_FILTER_FIELDS,
  CONVERSATION_TITLE_FILTER_FIELDS,
  FEEDBACK_FILTER_FIELDS,
  SKILL_FILTER_FIELDS,
  MEMORY_FILTER_FIELDS,
  FILE_FILTER_FIELDS,
  TOOL_ARGUMENT_FILTER_FIELDS,
  MODEL_PARAMETER_FILTER_FIELDS,
  ACTION_METADATA_FILTER_FIELDS,
  FILTER_PII_READY_PATTERNS,
  outputProtectionSchema,
  hasActiveFiltersConfig,
  hasActivePiiFields,
  hasActivePiiPatterns,
  PRIVATE_TEXT_MARKER,
  setPiiRegexProgramSizer,
} from './filters';
import { configSchema, messageFilterPiiSchema } from './config';

/** The server registers RE2 at startup (`configureMessageFilterRegexValidator`); do the same here. */
const re2Sizer = (pattern: string): { programSize: number; matchesEmpty: boolean } | null => {
  try {
    const compiled = RE2JS.compile(pattern);
    try {
      return {
        programSize: compiled.programSize(),
        matchesEmpty: compiled.matcher('').find(),
      };
    } finally {
      compiled.reset();
    }
  } catch {
    return null;
  }
};

beforeEach(() => {
  setPiiRegexProgramSizer(re2Sizer);
});

describe('PII regex program sizer', () => {
  const parses = (regex: string) =>
    filtersConfigSchema.safeParse({
      messages: { pii: { customPatterns: [{ id: 'org', label: 'Org', regex }] } },
    }).success;

  it('rejects every custom pattern until an engine is registered', () => {
    setPiiRegexProgramSizer(() => null);
    expect(parses('ORG-[A-Z0-9]+')).toBe(false);
  });

  it('accepts patterns the registered engine can compile', () => {
    expect(parses('ORG-[A-Z0-9]+')).toBe(true);
    expect(parses('(a)\\1')).toBe(false);
  });

  it('measures with the engine registered last, not a cached answer', () => {
    expect(parses('ORG-[A-Z0-9]+')).toBe(true);
    setPiiRegexProgramSizer(() => null);
    expect(parses('ORG-[A-Z0-9]+')).toBe(false);
  });
});

describe('filtersConfigSchema', () => {
  it('accepts source-first PII configuration with closed fields', () => {
    const result = filtersConfigSchema.parse({
      messages: { pii: { fields: [...MESSAGE_FILTER_FIELDS] } },
      prompts: { pii: { fields: [...PROMPT_FILTER_FIELDS] } },
      agentInstructions: { pii: { fields: [...AGENT_INSTRUCTION_FILTER_FIELDS] } },
      conversationStarters: {
        pii: { fields: [...CONVERSATION_STARTER_FILTER_FIELDS] },
      },
      conversationTitles: { pii: { fields: [...CONVERSATION_TITLE_FILTER_FIELDS] } },
      feedback: { pii: { fields: [...FEEDBACK_FILTER_FIELDS] } },
      skills: { pii: { fields: [...SKILL_FILTER_FIELDS] } },
      memories: { pii: { fields: [...MEMORY_FILTER_FIELDS] } },
      files: { pii: { fields: [...FILE_FILTER_FIELDS] } },
      toolArguments: { pii: { fields: [...TOOL_ARGUMENT_FILTER_FIELDS] } },
      modelParameters: { pii: { fields: [...MODEL_PARAMETER_FILTER_FIELDS] } },
      actionMetadata: { pii: { fields: [...ACTION_METADATA_FILTER_FIELDS] } },
    });

    expect(result.messages?.pii?.fields).toEqual(MESSAGE_FILTER_FIELDS);
    expect(result.toolArguments?.pii?.fields).toEqual(TOOL_ARGUMENT_FILTER_FIELDS);
    expect(result.modelParameters?.pii?.fields).toEqual(MODEL_PARAMETER_FILTER_FIELDS);
    expect(result.actionMetadata?.pii?.fields).toEqual(ACTION_METADATA_FILTER_FIELDS);
  });

  it('treats source and PII omission as disabled', () => {
    expect(filtersConfigSchema.parse({})).toEqual({});
    expect(filtersConfigSchema.parse({ messages: {} })).toEqual({ messages: {} });
    expect(hasActiveFiltersConfig({})).toBe(false);
    expect(hasActiveFiltersConfig({ messages: {} })).toBe(false);
    expect(hasActivePiiPatterns({ starterPatterns: [] })).toBe(false);
    expect(
      hasActiveFiltersConfig({
        skills: { pii: { fields: ['file_text'], starterPatterns: [] } },
      }),
    ).toBe(false);
  });

  it('accepts opt-in redact, audit, and block actions while rejecting unsupported actions', () => {
    expect(filtersConfigSchema.parse({ messages: { pii: {} } })).toEqual({
      messages: { pii: {} },
    });
    expect(
      filtersConfigSchema.parse({
        messages: { pii: { action: 'audit' } },
        prompts: { pii: { action: 'block' } },
      }),
    ).toEqual({
      messages: { pii: { action: 'audit' } },
      prompts: { pii: { action: 'block' } },
    });
    expect(filtersConfigSchema.safeParse({ messages: { pii: { action: 'redact' } } }).success).toBe(
      true,
    );
    expect(
      filtersConfigSchema.safeParse({
        messages: { pii: { action: 'forward' } },
      }).success,
    ).toBe(false);
  });

  it('rejects empty-matching custom patterns for action redact while keeping block and audit accepted', () => {
    const withPattern = (action: 'block' | 'audit' | 'redact' | undefined, regex: string) =>
      filtersConfigSchema.safeParse({
        messages: {
          pii: {
            ...(action == null ? {} : { action }),
            starterPatterns: [],
            customPatterns: [{ id: 'rule', label: 'Rule', regex }],
          },
        },
      });

    for (const regex of ['a*', 'foo|', '|SECRET', '(?:abc)?', '^', '$']) {
      const redacted = withPattern('redact', regex);
      expect(redacted.success).toBe(false);
      if (!redacted.success) {
        expect(redacted.error.issues[0]?.path).toEqual([
          'messages',
          'pii',
          'customPatterns',
          0,
          'regex',
        ]);
        expect(redacted.error.issues[0]?.message).toContain('empty string');
      }
      expect(withPattern(undefined, regex).success).toBe(true);
      expect(withPattern('block', regex).success).toBe(true);
      expect(withPattern('audit', regex).success).toBe(true);
    }

    expect(withPattern('redact', 'ORG-[A-Z0-9]+').success).toBe(true);
    expect(
      outputProtectionSchema.safeParse({
        version: 1,
        assistantText: {
          timeoutMs: 1_000,
          starterPatterns: [],
          customPatterns: [{ id: 'rule', label: 'Rule', regex: 'a*' }],
        },
      }).success,
    ).toBe(true);
  });

  it('bounds opt-in transformation controls and validates placeholder categories', () => {
    expect(filtersConfigSchema.parse({ messages: { pii: { action: 'redact' } } })).toEqual({
      messages: { pii: { action: 'redact' } },
    });
    expect(filtersConfigSchema.safeParse({ messages: { pii: { maxCharacters: 0 } } }).success).toBe(
      false,
    );
    expect(
      filtersConfigSchema.safeParse({ messages: { pii: { maxMatches: 4_097 } } }).success,
    ).toBe(false);
    expect(
      filtersConfigSchema.safeParse({
        messages: {
          pii: {
            action: 'redact',
            customPatterns: [{ id: 'email', label: 'Email', regex: 'a@b', category: 'email' }],
          },
        },
      }).success,
    ).toBe(true);
    expect(
      filtersConfigSchema.safeParse({
        messages: {
          pii: {
            customPatterns: [
              { id: 'email', label: 'Email', regex: 'a@b', category: 'secret-value' },
            ],
          },
        },
      }).success,
    ).toBe(false);
  });

  it('combines active-pattern and selected-field checks', () => {
    expect(hasActivePiiFields({}, ['arguments'])).toBe(true);
    expect(hasActivePiiFields({ fields: ['name'] }, ['arguments'])).toBe(false);
    expect(hasActivePiiFields({ fields: ['arguments'], starterPatterns: [] }, ['arguments'])).toBe(
      false,
    );
    expect(STORED_MESSAGE_FILTER_FIELDS).not.toEqual(
      expect.arrayContaining(['answer', 'decision_response', 'decision_reason']),
    );
  });

  it('accepts an explicit attribution policy for legacy assistant content', () => {
    expect(
      filtersConfigSchema.parse({
        messages: { unattributedAssistantContent: 'inspect' },
      }),
    ).toEqual({ messages: { unattributedAssistantContent: 'inspect' } });
    expect(
      filtersConfigSchema.parse({
        messages: { unattributedAssistantContent: 'model_output' },
      }),
    ).toEqual({ messages: { unattributedAssistantContent: 'model_output' } });
    expect(
      filtersConfigSchema.safeParse({
        messages: { unattributedAssistantContent: 'block' },
      }).success,
    ).toBe(false);
    expect(
      hasActiveFiltersConfig({
        messages: { unattributedAssistantContent: 'inspect' },
      }),
    ).toBe(true);
    expect(
      hasActiveFiltersConfig({
        messages: { unattributedAssistantContent: 'model_output' },
      }),
    ).toBe(false);
  });

  it('rejects resource-amplifying pattern configurations', () => {
    const parses = (customPatterns: Array<{ id: string; label: string; regex: string }>) =>
      filtersConfigSchema.safeParse({ messages: { pii: { customPatterns } } }).success;

    expect(
      parses(
        Array.from({ length: 9 }, (_, index) => ({
          id: `expanded-${index}`,
          label: `Expanded ${index}`,
          regex: `a{1000}Q${index}`,
        })),
      ),
    ).toBe(false);
    expect(
      parses(
        Array.from({ length: 17 }, (_, index) => ({
          id: `large-${index}`,
          label: `Large ${index}`,
          regex: 'a'.repeat(512),
        })),
      ),
    ).toBe(false);
    expect(
      parses(
        Array.from({ length: 257 }, (_, index) => ({
          id: `pattern-${index}`,
          label: `Pattern ${index}`,
          regex: `VALUE-${index}`,
        })),
      ),
    ).toBe(false);
    expect(
      parses(
        Array.from({ length: 256 }, (_, index) => ({
          id: `bounded-${index}`,
          label: `Bounded ${index}`,
          regex: `a{15}Q${index}`,
        })),
      ),
    ).toBe(true);

    expect(
      filtersConfigSchema.safeParse({
        messages: {
          pii: {
            starterPatterns: [],
            customPatterns: Array.from({ length: 128 }, (_, index) => ({
              id: `message-${index}`,
              label: `Message ${index}`,
              regex: `M${index}`,
            })),
          },
        },
        prompts: {
          pii: {
            starterPatterns: [],
            customPatterns: Array.from({ length: 129 }, (_, index) => ({
              id: `prompt-${index}`,
              label: `Prompt ${index}`,
              regex: `P${index}`,
            })),
          },
        },
      }).success,
    ).toBe(false);
    expect(
      filtersConfigSchema.safeParse({
        messages: {
          pii: {
            starterPatterns: [],
            customPatterns: Array.from({ length: 128 }, (_, index) => ({
              id: `message-boundary-${index}`,
              label: `Message boundary ${index}`,
              regex: `MB${index}`,
            })),
          },
        },
        prompts: {
          pii: {
            starterPatterns: [],
            customPatterns: Array.from({ length: 128 }, (_, index) => ({
              id: `prompt-boundary-${index}`,
              label: `Prompt boundary ${index}`,
              regex: `PB${index}`,
            })),
          },
        },
      }).success,
    ).toBe(true);
  });

  it('keeps default patterns, custom patterns, and explicit file fail-close active', () => {
    expect(hasActivePiiPatterns({})).toBe(true);
    expect(
      hasActivePiiPatterns({
        starterPatterns: [],
        customPatterns: [{ id: 'custom', label: 'custom', regex: 'CUSTOM' }],
      }),
    ).toBe(true);
    expect(
      hasActiveFiltersConfig({
        files: {
          pii: {
            fields: ['content'],
            starterPatterns: [],
            uninspectable: 'block',
          },
        },
      }),
    ).toBe(true);
    expect(
      hasActiveFiltersConfig({
        files: {
          pii: {
            fields: ['name'],
            starterPatterns: [],
            uninspectable: 'block',
          },
        },
      }),
    ).toBe(false);
  });

  it('accepts user-submitted agent categories and message names as explicit fields', () => {
    expect(
      filtersConfigSchema.parse({
        messages: { pii: { fields: ['name'] } },
        agentInstructions: { pii: { fields: ['category'] } },
      }),
    ).toEqual({
      messages: { pii: { fields: ['name'] } },
      agentInstructions: { pii: { fields: ['category'] } },
    });
  });

  it('preserves legacy-shaped starter and custom patterns', () => {
    const result = filtersConfigSchema.parse({
      skills: {
        pii: {
          starterPatterns: ['sk_prefix'],
          customPatterns: [
            {
              id: 'example',
              label: 'Example value',
              regex: 'EXAMPLE-[A-Z0-9]+',
            },
          ],
        },
      },
    });

    expect(result.skills?.pii?.starterPatterns).toEqual(['sk_prefix']);
    expect(result.skills?.pii?.customPatterns).toEqual([
      {
        id: 'example',
        label: 'Example value',
        regex: 'EXAMPLE-[A-Z0-9]+',
      },
    ]);
  });

  it('supports explicit fail-closed handling for opaque file content', () => {
    expect(
      filtersConfigSchema.parse({
        files: {
          pii: {
            fields: ['content'],
            uninspectable: 'block',
          },
        },
      }),
    ).toEqual({
      files: {
        pii: {
          fields: ['content'],
          uninspectable: 'block',
        },
      },
    });
  });

  it('rejects unknown sources, filter types, fields, and nested keys', () => {
    expect(filtersConfigSchema.safeParse({ titles: { pii: {} } }).success).toBe(false);
    expect(filtersConfigSchema.safeParse({ messages: { credentials: {} } }).success).toBe(false);
    expect(
      filtersConfigSchema.safeParse({ messages: { pii: { fields: ['instructions'] } } }).success,
    ).toBe(false);
    expect(
      filtersConfigSchema.safeParse({ messages: { pii: { fields: ['text'], enabled: true } } })
        .success,
    ).toBe(false);
    expect(
      filtersConfigSchema.safeParse({
        messages: { pii: { starterPatterns: ['misspelled_pattern'] } },
      }).success,
    ).toBe(false);
    expect(
      filtersConfigSchema.safeParse({
        files: { pii: { uninspectable: 'quarantine' } },
      }).success,
    ).toBe(false);
  });

  it('rejects empty field selections and patterns outside the bounded linear-time syntax', () => {
    expect(filtersConfigSchema.safeParse({ messages: { pii: { fields: [] } } }).success).toBe(
      false,
    );
    expect(
      filtersConfigSchema.safeParse({
        messages: { pii: { fields: Array.from({ length: 257 }, () => 'text') } },
      }).success,
    ).toBe(false);
    expect(
      filtersConfigSchema.safeParse({
        messages: {
          pii: {
            customPatterns: [{ id: 'broken', label: 'Broken', regex: '(' }],
          },
        },
      }).success,
    ).toBe(false);
    expect(
      filtersConfigSchema.safeParse({
        messages: {
          pii: {
            customPatterns: [
              { id: 'strict', label: 'Strict', regex: 'STRICT-[0-9]+', extra: true },
            ],
          },
        },
      }).success,
    ).toBe(false);
    expect(
      filtersConfigSchema.safeParse({
        messages: {
          pii: {
            customPatterns: [{ id: 'lookahead', label: 'Unsupported', regex: '(?=unsafe)' }],
          },
        },
      }).success,
    ).toBe(false);
    expect(
      filtersConfigSchema.safeParse({
        messages: {
          pii: {
            customPatterns: [{ id: 'too-long', label: 'Too long', regex: 'a'.repeat(513) }],
          },
        },
      }).success,
    ).toBe(false);
  });

  it('integrates with the root config while preserving messageFilter compatibility', () => {
    const parsed = configSchema.parse({
      version: '1.2.1',
      filters: {
        prompts: {
          pii: {
            fields: ['text'],
          },
        },
      },
      messageFilter: {
        pii: {
          starterPatterns: ['sk_prefix'],
        },
      },
    });

    expect(parsed.filters?.prompts?.pii?.fields).toEqual(['text']);
    expect(parsed.messageFilter?.pii?.starterPatterns).toEqual(['sk_prefix']);
    expect(
      messageFilterPiiSchema.parse({ starterPatterns: ['legacy-unknown'] }).starterPatterns,
    ).toEqual(['legacy-unknown']);
    expect(
      messageFilterPiiSchema.safeParse({
        customPatterns: [{ id: 'legacy-redos', label: 'Unsafe', regex: '(a+)+$' }],
      }).success,
    ).toBe(true);
    expect(
      messageFilterPiiSchema.safeParse({
        customPatterns: [{ id: 'legacy-broken', label: 'Broken', regex: '(' }],
      }).success,
    ).toBe(false);
    expect(
      messageFilterPiiSchema.safeParse({
        customPatterns: [{ id: 'legacy-long', label: 'Too long', regex: 'a'.repeat(513) }],
      }).success,
    ).toBe(false);
    expect(
      messageFilterPiiSchema.safeParse({
        customPatterns: Array.from({ length: 17 }, (_, index) => ({
          id: `legacy-large-${index}`,
          label: `Legacy large ${index}`,
          regex: 'a'.repeat(512),
        })),
      }).success,
    ).toBe(false);
    expect(
      messageFilterPiiSchema.safeParse({
        starterPatterns: Array.from({ length: 257 }, () => 'sk_prefix'),
      }).success,
    ).toBe(false);
    expect(
      messageFilterPiiSchema.safeParse({
        customPatterns: [{ id: 'legacy-lookahead', label: 'Lookahead', regex: '(?=LEGACY)LEGACY' }],
      }).success,
    ).toBe(true);
    expect(
      messageFilterPiiSchema.safeParse({
        customPatterns: [
          { id: 'legacy-backreference', label: 'Backreference', regex: '(LEGACY)-\\1' },
        ],
      }).success,
    ).toBe(true);
    expect(
      messageFilterPiiSchema.parse({
        customPatterns: [{ id: 'legacy', label: 'Legacy', regex: 'LEGACY-[0-9]+', ignored: true }],
      }),
    ).toEqual({
      customPatterns: [{ id: 'legacy', label: 'Legacy', regex: 'LEGACY-[0-9]+' }],
    });
  });
});

describe('ready-made patterns', () => {
  it('accepts every name in a filter and refuses an unknown one', () => {
    const parse = (starterPatterns: readonly string[]) =>
      filtersConfigSchema.safeParse({ files: { pii: { starterPatterns } } }).success;
    expect(parse(FILTER_PII_READY_PATTERNS)).toBe(true);
    expect(parse(['email'])).toBe(false);
  });

  it('keeps them out of output protection', () => {
    const parse = (starterPatterns: readonly string[]) =>
      outputProtectionSchema.safeParse({
        version: 1,
        assistantText: { timeoutMs: 1_000, starterPatterns },
      }).success;
    expect(parse(['sk_prefix'])).toBe(true);
    expect(parse(['email_address'])).toBe(false);
  });

  it('gives each category a stored marker', () => {
    const marker = new RegExp(`^${PRIVATE_TEXT_MARKER}$`);
    const revision = 'a'.repeat(32);
    for (const type of ['EMAIL', 'PAYMENT_CARD', 'BANK_ACCOUNT', 'GOVERNMENT_ID', 'CUSTOM']) {
      expect(marker.exec(`[${type}_2_${revision}]`)?.[1]).toBe(revision);
    }
    expect(marker.test(`[OTHER_2_${revision}]`)).toBe(false);
  });
});
