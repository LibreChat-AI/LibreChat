import { tool } from '@librechat/agents/langchain/tools';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import { toolValidationFeedback } from './validationFeedback';

describe('toolValidationFeedback', () => {
  it('explains a misrouted poll without invoking Bash or disclosing values', async () => {
    const execute = jest.fn(async () => 'executed');
    const bash = tool(execute, {
      name: 'bash_tool',
      description: 'Runs commands',
      schema: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    });
    const input = { background_task_id: 'private-task-id', intent: 'private-intent' };
    const error = await bash.invoke(input).catch((failure: Error) => failure);
    const feedback = toolValidationFeedback(error, bash.name, bash.schema, input, true);
    expect(execute).not.toHaveBeenCalled();
    expect(feedback).toContain('Missing required fields: command');
    expect(feedback).toContain('call check_background_task');
    expect(feedback).not.toContain('private-');
    expect(toolValidationFeedback(error, bash.name, bash.schema, input)).not.toContain(
      'check_background_task',
    );
  });

  it('does not rewrite execution failures that happen to use the parser message', () => {
    expect(
      toolValidationFeedback(
        new Error('Received tool input did not match expected schema'),
        'bash_tool',
      ),
    ).toBeUndefined();
  });

  it('reports primitive type mismatches using schema metadata only', async () => {
    const execute = jest.fn(async () => 'executed');
    const bash = tool(execute, {
      name: 'bash_tool',
      description: 'Runs commands',
      schema: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    });
    const input = { command: { secret: 'never-echo' } };
    const error = await bash.invoke(input).catch((failure: Error) => failure);
    const feedback = toolValidationFeedback(error, bash.name, bash.schema, input);
    expect(feedback).toContain('command (expected string)');
    expect(feedback).not.toContain('never-echo');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('toolValidationFeedback type checks', () => {
  /** Raw MCP JSON Schemas (e.g. Pydantic unions) are wider than the SDK's schema type. */
  const jsonSchema = (schema: object) => schema as StructuredToolInterface['schema'];
  const parserError = (): Error => {
    class ToolInputParsingException extends Error {}
    return new ToolInputParsingException('Received tool input did not match expected schema');
  };

  it('reports union, object, array and integer mismatches past the eighth property', () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 11; i++) {
      properties[`field_${i}`] = { type: 'string' };
    }
    properties.custom_fields = { type: ['object', 'null'] };
    properties.tags = { type: 'array' };
    properties.count = { type: 'integer' };
    properties.meta = { type: 'object' };
    properties.anything = {};
    const schema = jsonSchema({ type: 'object', properties });
    const input = {
      custom_fields: '{"secret":"never-echo"}',
      tags: 'never-echo',
      count: 1.5,
      meta: [],
      anything: 'never-echo',
      confirm: true,
    };
    const feedback = toolValidationFeedback(parserError(), 'create_work_package', schema, input);
    expect(feedback).toContain(
      'Invalid field types: custom_fields (expected object or null), tags (expected array), count (expected integer), meta (expected object).',
    );
    expect(feedback).not.toContain('never-echo');
    expect(feedback).not.toContain('anything');
    expect(feedback).not.toContain('confirm');
  });

  it('accepts values matching any member of a union and skips unknown types', () => {
    const schema = jsonSchema({
      type: 'object',
      properties: {
        custom_fields: { type: ['object', 'null'] },
        limit: { type: ['integer', 'null'] },
        ratio: { type: 'number' },
        odd: { type: ['string', 'custom-type'] },
      },
    });
    const input = { custom_fields: null, limit: 3, ratio: 0.5, odd: 4 };
    expect(toolValidationFeedback(parserError(), 'tool', schema, input)).not.toContain(
      'Invalid field types',
    );
  });

  it('reads anyOf and oneOf unions and the nullable flag', () => {
    const schema = jsonSchema({
      type: 'object',
      properties: {
        custom_fields: { anyOf: [{ type: 'object', additionalProperties: {} }, { type: 'null' }] },
        mode: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
        collapsed: { type: 'object', nullable: true },
        pattern: { anyOf: [{ type: 'string' }, { not: {} }] },
      },
    });
    const invalid = { custom_fields: '{}', mode: false, collapsed: 'x', pattern: 4 };
    const feedback = toolValidationFeedback(parserError(), 'tool', schema, invalid);
    expect(feedback).toContain(
      'Invalid field types: custom_fields (expected object or null), mode (expected string or integer), collapsed (expected object or null).',
    );
    expect(feedback).not.toContain('pattern');
    const valid = { custom_fields: null, mode: 2, collapsed: null };
    expect(toolValidationFeedback(parserError(), 'tool', schema, valid)).not.toContain(
      'Invalid field types',
    );
  });

  it('caps reported fields rather than inspected properties', () => {
    const properties: Record<string, unknown> = {};
    const input: Record<string, unknown> = {};
    const required: string[] = [];
    for (let i = 0; i < 14; i++) {
      properties[`field_${i}`] = { type: 'string' };
      input[`field_${i}`] = i < 4 ? 'valid' : i;
      required.push(`req_${i}`);
      if (i < 4) {
        input[`req_${i}`] = 'present';
      }
    }
    const schema = jsonSchema({ type: 'object', properties, required });
    const feedback = toolValidationFeedback(parserError(), 'tool', schema, input);
    expect(feedback).toContain('Missing required fields: req_4,');
    expect(feedback).toContain('req_11.');
    expect(feedback).not.toContain('req_12');
    expect(feedback).toContain('Invalid field types: field_4 (expected string),');
    expect(feedback).toContain('field_11 (expected string).');
    expect(feedback).not.toContain('field_12');
    expect(feedback).not.toContain('field_3 ');
  });
});

describe('toolValidationFeedback nested fields', () => {
  const schema = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        maxItems: 3,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', maxLength: 5 },
            count: { type: 'integer', minimum: 1 },
          },
          required: ['title'],
        },
      },
      code: { type: 'string', pattern: '^[A-Z]{3}$' },
      unit: { type: 'string', enum: ['kg', 'lb'] },
    },
  };

  /** Runs the call through the real parser, so that each case is one that it does refuse. */
  const feedbackFor = async (declared: object, input: Record<string, unknown>) => {
    const execute = jest.fn(async () => 'executed');
    const target = tool(execute, {
      name: 'save_items',
      description: 'Saves items',
      schema: declared as { type: 'object' },
    });
    const error = await target.invoke(input).catch((failure: Error) => failure);
    expect(execute).not.toHaveBeenCalled();
    return toolValidationFeedback(error, target.name, target.schema, input);
  };

  it.each([
    [{ items: 'never-echo' }, 'Invalid field types: items (expected array).'],
    [{ items: [{ count: 1 }] }, 'Missing required fields: items.0.title.'],
    [
      { items: [{ title: 'ok' }, { title: 'ok', count: 'never-echo' }] },
      'Invalid field types: items.1.count (expected integer).',
    ],
    [
      { items: [{ title: 'never-echo' }] },
      'Invalid field values: items.0.title: longer than 5 characters.',
    ],
    [{ items: [{ title: 'ok', count: 0 }] }, 'Invalid field values: items.0.count: less than 1.'],
    [
      { items: [{ title: 'a' }, { title: 'a' }, { title: 'a' }, { title: 'a' }] },
      'Invalid field values: items: more than 3 items.',
    ],
    [{ code: 'never-echo' }, 'Invalid field values: code: does not match the declared pattern.'],
    [{ unit: 'never-echo' }, 'Invalid field values: unit: not one of "kg", "lb".'],
  ])('names the field and the rule for %j', async (input, expected) => {
    const feedback = await feedbackFor(schema, input);
    expect(feedback).toContain(expected);
    expect(feedback).not.toContain('never-echo');
  });

  it('follows local references and the one union member that fits the value', async () => {
    const feedback = await feedbackFor(
      {
        type: 'object',
        $defs: {
          Owner: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
          },
        },
        properties: { owner: { anyOf: [{ $ref: '#/$defs/Owner' }, { type: 'null' }] } },
      },
      { owner: {} },
    );
    expect(feedback).toContain('Missing required fields: owner.name.');
  });

  it('names no rule when several union members fit the value', async () => {
    const feedback = await feedbackFor(
      {
        type: 'object',
        properties: {
          target: {
            anyOf: [
              { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
              { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
            ],
          },
        },
      },
      { target: {} },
    );
    expect(feedback).toBe(
      'Tool "save_items" input failed schema validation. Use this tool\'s declared arguments.',
    );
  });

  it('counts characters as the parser does', async () => {
    const declared = {
      type: 'object',
      properties: { mark: { type: 'string', maxLength: 2 }, size: { type: 'integer' } },
    };
    const feedback = await feedbackFor(declared, { mark: '😀😀', size: 'x' });
    expect(feedback).toContain('size (expected integer)');
    expect(feedback).not.toContain('mark');
  });

  it('ends on a schema that refers to itself and on a very large input', async () => {
    const declared = {
      type: 'object',
      $defs: {
        Node: {
          type: 'object',
          properties: { next: { $ref: '#/$defs/Node' }, size: { type: 'integer' } },
        },
        Loop: { $ref: '#/$defs/Loop' },
      },
      properties: { node: { $ref: '#/$defs/Node' }, list: { type: 'array', items: {} } },
    };
    const list = Array.from({ length: 50_000 }, () => 'never-echo');
    const feedback = await feedbackFor(declared, { node: { next: { size: 'never-echo' } }, list });
    expect(feedback).toContain('node.next.size (expected integer)');
    expect(feedback).not.toContain('never-echo');

    class ToolInputParsingException extends Error {}
    const error = new ToolInputParsingException(
      'Received tool input did not match expected schema',
    );
    const looped = { ...declared, properties: { node: { $ref: '#/$defs/Loop' } } };
    expect(
      toolValidationFeedback(error, 'save_items', looped as StructuredToolInterface['schema'], {
        node: 1,
      }),
    ).toContain('failed schema validation');
  });
});
