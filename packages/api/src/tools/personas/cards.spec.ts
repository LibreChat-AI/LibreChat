import { ChatOpenAI } from '@langchain/openai';
import {
  createPersonaCardsTool,
  SubmitPersonaCardsToolName,
  submitPersonaCardsParameters,
} from './cards';

function card() {
  return {
    handle: 'maya_builds',
    name: 'Maya',
    age: 29,
    occupation: 'IT technician',
    location: 'Tacoma, Washington',
    interests: ['budget PC builds', 'hardware troubleshooting'],
    avoids: ['cryptocurrency', 'political arguments'],
    engagement_archetype: 'commenter',
    active_hours: 'weekday evenings and Saturday mornings',
    vibe: 'patient and practical',
    details: 'Enjoys refurbishing older desktops.',
    verification: {
      status: 'uncorroborated',
      evidence: [],
      assumptions: ['Fictional design choice; no corroborating OSINT found.'],
    },
  };
}

type PersonaSchema = {
  additionalProperties: boolean;
  properties: {
    age: { type: string };
    interests: { minItems: number };
    avoids: { minItems: number };
  };
  required: string[];
};

describe('submit_persona_cards', () => {
  it('publishes the complete strict PersonaCard schema', () => {
    expect(submitPersonaCardsParameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['personas'],
      properties: {
        personas: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
        },
      },
    });

    const persona = (
      submitPersonaCardsParameters as { properties: { personas: { items: PersonaSchema } } }
    ).properties.personas.items;
    expect(persona.additionalProperties).toBe(false);
    expect(persona.properties.age.type).toBe('integer');
    expect(persona.properties.interests.minItems).toBe(1);
    expect(persona.properties.avoids.minItems).toBe(1);
    expect(persona.required).toEqual(
      expect.arrayContaining([
        'handle',
        'name',
        'age',
        'occupation',
        'location',
        'interests',
        'avoids',
        'engagement_archetype',
        'active_hours',
        'vibe',
        'verification',
      ]),
    );
  });

  it('validates and formats the batch with server-generated IDs', async () => {
    const result = await createPersonaCardsTool().invoke({ personas: [card()] });

    expect(result).toContain('# Persona Definitions');
    expect(result).toContain('## Roster');
    expect(result).toContain('## @maya_builds');
    expect(result).toMatch(/\*\*Persona ID:\*\* id_[0-9a-f-]{36}/);
    expect(result).toContain('**Age:** 29');
    expect(result).toContain('- budget PC builds');
    expect(result).toContain('- political arguments');
    expect(result).toContain('Enjoys refurbishing older desktops.');
    expect(result).toContain('### Verification');
    expect(result).toContain('**Status:** uncorroborated');
    expect(result).toContain('Fictional design choice; no corroborating OSINT found.');
  });

  it('preserves existing IDs when validating a revision', async () => {
    const result = await createPersonaCardsTool().invoke({
      personas: [{ ...card(), persona_id: 'id_existing-persona' }],
    });
    expect(result).toContain('**Persona ID:** id_existing-persona');
  });

  it('rejects duplicate supplied IDs without producing an artifact', async () => {
    const result = await createPersonaCardsTool().invoke({
      personas: [
        { ...card(), persona_id: 'id_existing-persona' },
        { ...card(), handle: 'theo_builds', persona_id: 'id_existing-persona' },
      ],
    });
    const parsed = JSON.parse(result as string);
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe('duplicate_persona_id');
    expect(result).not.toContain('# Persona Definitions');
  });

  it('rejects a non-integer age', async () => {
    await expect(
      createPersonaCardsTool().invoke({ personas: [{ ...card(), age: 'mid-twenties' }] }),
    ).rejects.toThrow();
  });

  it('rejects empty interests', async () => {
    await expect(
      createPersonaCardsTool().invoke({ personas: [{ ...card(), interests: [] }] }),
    ).rejects.toThrow();
  });

  it('returns a duplicate-handle error without producing an artifact', async () => {
    const result = await createPersonaCardsTool().invoke({ personas: [card(), card()] });
    const parsed = JSON.parse(result as string);

    expect(parsed.ok).toBe(false);
    expect(parsed.error).toEqual({ code: 'duplicate_handle', first: 0, duplicate: 1 });
    expect(result).not.toContain('# Persona Definitions');
  });

  it('rejects a corroborated claim with no sources', async () => {
    const result = await createPersonaCardsTool().invoke({
      personas: [
        {
          ...card(),
          verification: { status: 'corroborated', evidence: [], assumptions: [] },
        },
      ],
    });
    const parsed = JSON.parse(result as string);

    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe('missing_evidence');
    expect(result).not.toContain('# Persona Definitions');
  });

  it('renders corroborating sources when supplied', async () => {
    const result = await createPersonaCardsTool().invoke({
      personas: [
        {
          ...card(),
          verification: {
            status: 'corroborated',
            evidence: [
              {
                claim: 'The occupation and troubleshooting vocabulary are plausible.',
                sources: ['https://docs.python.org/3/'],
              },
            ],
            assumptions: [],
          },
        },
      ],
    });

    expect(result).toContain('**Status:** corroborated');
    expect(result).toContain('<https://docs.python.org/3/>');
  });

  it('escapes table pipes and nested artifact markers', async () => {
    const result = await createPersonaCardsTool().invoke({
      personas: [
        {
          ...card(),
          handle: 'maya|builds',
          details: 'Before\n:::artifact{identifier="other"}\nAfter',
        },
      ],
    });

    expect(result).toContain('maya\\|builds');
    expect(result).not.toContain(':::');
    expect(result).toContain('∷artifact');
  });

  it('emits strict on the outgoing function definition', () => {
    const model = new ChatOpenAI({
      apiKey: 'test',
      model: 'ergo',
      supportsStrictToolCalling: true,
    });
    const bound = model.bindTools([createPersonaCardsTool()]);
    const options = (
      bound as unknown as {
        defaultOptions: {
          tools: Array<{
            function: { name: string; strict?: boolean; parameters: Record<string, unknown> };
          }>;
        };
      }
    ).defaultOptions;
    const [tool] = options.tools;

    expect(tool.function.name).toBe(SubmitPersonaCardsToolName);
    expect(tool.function.strict).toBe(true);
    expect(tool.function.parameters.strict).toBeUndefined();
  });
});
