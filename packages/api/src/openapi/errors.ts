import { z } from 'zod';
import type { ZodTypeAny } from 'zod';
import type { EndpointContract, RawContent, ResponseContract } from './adapter';

/** String fallbacks that Express serves as `text/html` from the final application error controller. */
export const genericServerErrorContent: RawContent = {
  'text/html': {
    schema: {
      type: 'string',
      enum: ['An unknown error occurred.', 'Processing error in ErrorController.'],
    },
  },
};

/**
 * The flat `{ error }` envelope the auth middleware sends for 401 (`{ error: 'Unauthorized' }`)
 * and for its own 500 (`{ error: 'Internal server error' }`). One field, distinct from the nested
 * `agentManagementErrorSchema`.
 */
export const errorMessageResponseSchema: z.ZodType<{ error: string }> = z
  .object({ error: z.string() })
  .strict();

/**
 * When the bound account is being deleted, the auth middleware sends 409 with a flat
 * `{ error, code: 'ACCOUNT_DELETION_IN_PROGRESS' }` body. The code is a fixed discriminator.
 */
export const accountDeletionResponseSchema: z.ZodType<{
  error: string;
  code: 'ACCOUNT_DELETION_IN_PROGRESS';
}> = z.object({ error: z.string(), code: z.literal('ACCOUNT_DELETION_IN_PROGRESS') }).strict();

/**
 * The ban middleware (403) and the default file-upload limiter (429) send a flat `{ message }`
 * body, distinct from the other error shapes.
 */
export const messageResponseSchema: z.ZodType<{ message: string }> = z
  .object({ message: z.string() })
  .strict();

/**
 * The global JSON body parser runs before these routes and, on malformed JSON, returns 400 with
 * a flat `{ error: 'Invalid JSON format', message }` body. The `error` field is a fixed discriminator.
 */
export const jsonParseErrorSchema: z.ZodType<{ error: 'Invalid JSON format'; message: string }> = z
  .object({ error: z.literal('Invalid JSON format'), message: z.string() })
  .strict();

/**
 * The global body parsers run before these routes and pass body size, read, charset, and content
 * encoding errors to `ErrorController`, which responds with a flat `{ code, message }` JSON body.
 */
export const requestBodyErrorCodeSchema = z.enum([
  'request_too_large',
  'too_many_parameters',
  'unsupported_charset',
  'unsupported_encoding',
  'request_aborted',
  'request_size_invalid',
  'request_depth_exceeded',
  'invalid_request_body',
]);

export const requestBodyErrorSchema: z.ZodType<{
  code: z.infer<typeof requestBodyErrorCodeSchema>;
  message: string;
}> = z.object({ code: requestBodyErrorCodeSchema, message: z.string() }).strict();

const JSON_PARSE_ERROR_REF = '#/components/schemas/JsonParseError';
const REQUEST_BODY_ERROR_REF = '#/components/schemas/RequestBodyError';

type PreRouteResponse = {
  status: number;
  description: string;
  mergedDescription: string;
  schemas: { schema: ZodTypeAny; ref: string }[];
};

const preRouteJsonBodyResponses: PreRouteResponse[] = [
  {
    status: 400,
    description: 'Malformed JSON, aborted request, content-length mismatch, or unreadable body',
    mergedDescription:
      'Also returned for aborted requests, content-length mismatches, or unreadable request bodies',
    schemas: [
      { schema: jsonParseErrorSchema, ref: JSON_PARSE_ERROR_REF },
      { schema: requestBodyErrorSchema, ref: REQUEST_BODY_ERROR_REF },
    ],
  },
  {
    status: 413,
    description: 'Request body exceeds the server size limit',
    mergedDescription: 'Also returned when the request body exceeds the server size limit',
    schemas: [{ schema: requestBodyErrorSchema, ref: REQUEST_BODY_ERROR_REF }],
  },
  {
    status: 415,
    description: 'Unsupported request body charset or content encoding',
    mergedDescription: 'Also returned for an unsupported request body charset or content encoding',
    schemas: [{ schema: requestBodyErrorSchema, ref: REQUEST_BODY_ERROR_REF }],
  },
];

function buildZodSchema(schemas: ZodTypeAny[]): ZodTypeAny {
  if (schemas.length === 1) {
    return schemas[0];
  }
  return z.union(schemas as [ZodTypeAny, ZodTypeAny, ...ZodTypeAny[]]);
}

function buildRawRefSchema(refs: string[]): Record<string, unknown> {
  if (refs.length === 1) {
    return { $ref: refs[0] };
  }
  return { anyOf: refs.map((ref) => ({ $ref: ref })) };
}

function unionZodSchemas(existing: ZodTypeAny, additions: ZodTypeAny[]): ZodTypeAny {
  const members =
    existing instanceof z.ZodUnion ? [...(existing.options as ZodTypeAny[])] : [existing];
  let changed = false;
  for (const addition of additions) {
    if (!members.includes(addition)) {
      members.push(addition);
      changed = true;
    }
  }
  if (!changed) {
    return existing;
  }
  return buildZodSchema(members);
}

function unionRawJsonSchema(
  existing: Record<string, unknown>,
  refs: string[],
): Record<string, unknown> {
  const existingMembers = Array.isArray(existing.anyOf)
    ? [...(existing.anyOf as Record<string, unknown>[])]
    : [existing];
  for (const ref of refs) {
    if (!existingMembers.some((member) => member.$ref === ref)) {
      existingMembers.push({ $ref: ref });
    }
  }
  return existingMembers.length === 1 ? existingMembers[0] : { anyOf: existingMembers };
}

function mergeDescription(existing: string, addition: string): string {
  const base = existing.trimEnd().replace(/\.$/, '');
  return `${base}. ${addition}.`;
}

function mergePreRouteResponse(
  existing: ResponseContract,
  addition: PreRouteResponse,
): ResponseContract {
  const description = mergeDescription(existing.description, addition.mergedDescription);
  const zodSchemas = addition.schemas.map((item) => item.schema);
  const refs = addition.schemas.map((item) => item.ref);

  if (existing.content) {
    const existingJson = existing.content['application/json'];
    const jsonSchema = existingJson
      ? unionRawJsonSchema(existingJson.schema, refs)
      : buildRawRefSchema(refs);
    return {
      ...existing,
      description,
      content: {
        ...existing.content,
        'application/json': { schema: jsonSchema },
      },
    };
  }

  if (existing.schema) {
    return {
      ...existing,
      description,
      schema: unionZodSchemas(existing.schema, zodSchemas),
    };
  }

  return {
    ...existing,
    description,
    schema: buildZodSchema(zodSchemas),
  };
}

/**
 * Adds pre-route body-parser error responses (400, 413, 415) to every operation that accepts a
 * JSON request body, preserving existing route response definitions and combining differing shapes.
 */
export function withRequestBodyErrors(contract: EndpointContract): EndpointContract {
  const takesJsonBody = Boolean(contract.body || contract.rawBody?.content['application/json']);
  if (!takesJsonBody) {
    return contract;
  }

  const responses = [...contract.responses];
  for (const addition of preRouteJsonBodyResponses) {
    let lastIndex = -1;
    for (let i = responses.length - 1; i >= 0; i -= 1) {
      if (responses[i].status === addition.status) {
        lastIndex = i;
        break;
      }
    }

    if (lastIndex !== -1) {
      responses[lastIndex] = mergePreRouteResponse(responses[lastIndex], addition);
      continue;
    }

    const zodSchemas = addition.schemas.map((item) => item.schema);
    responses.push({
      status: addition.status,
      description: addition.description,
      schema: buildZodSchema(zodSchemas),
    });
  }

  return { ...contract, responses };
}
