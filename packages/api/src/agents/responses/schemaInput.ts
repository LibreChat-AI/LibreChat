import { EModelEndpoint, responsesToolSchemaLimitsSchema } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { ServerRequest } from '~/types/http';
import { SUBSCHEMA_KEYWORDS, SUBSCHEMA_MAP_KEYWORDS } from '~/tools/schemaKeywords';
import { takeResponseToolParameters } from '~/middleware/sanitize';
import { sendResponsesErrorResponse } from './service';

type Position = 'schema' | 'map' | 'data';
const unsafeNames = new Set(['constructor', 'prototype', '__proto__']);
const defaults = responsesToolSchemaLimitsSchema.parse({});

function localPointer(ref: unknown): boolean {
  if (ref === '#') return true;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return false;
  try {
    const path = decodeURIComponent(ref.slice(1));
    return (
      !/~(?![01])/.test(path) &&
      !path.split('/').some((part) => unsafeNames.has(part.replace(/~1/g, '/').replace(/~0/g, '~')))
    );
  } catch {
    return false;
  }
}

/** Keys generators add that say nothing about the arguments. A nested `$id` would move the base of
 * the references below it, so only the one at the root is dropped. */
function isAnnotation(key: string, depth: number): boolean {
  return key === '$schema' || key === '$comment' || (key === '$id' && depth === 0);
}

/** Checks a schema in place and drops its annotation keys. */
function safeSchema(
  value: unknown,
  budget: { remaining: number; maxDepth: number },
  depth: number,
  position: Position,
): boolean {
  if (depth > budget.maxDepth || --budget.remaining < 0) return false;
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value))
    return (
      value.length <= budget.remaining &&
      value.every((child) => safeSchema(child, budget, depth + 1, position))
    );
  const fields = value as Record<string, unknown>;
  for (const key in fields) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
    const child = fields[key];
    if (position === 'schema' && isAnnotation(key, depth)) {
      delete fields[key];
      continue;
    }
    if (
      unsafeNames.has(key) ||
      key.includes('.') ||
      (key.startsWith('$') &&
        !(
          position === 'schema' &&
          ((key === '$ref' && localPointer(child)) ||
            (key === '$defs' &&
              child != null &&
              typeof child === 'object' &&
              !Array.isArray(child)))
        ))
    )
      return false;
    if (
      position === 'map' &&
      typeof child !== 'boolean' &&
      (child == null || typeof child !== 'object' || Array.isArray(child))
    )
      return false;
    let next: Position = 'data';
    if (position === 'map' || (position === 'schema' && SUBSCHEMA_KEYWORDS.has(key)))
      next = 'schema';
    else if (position === 'schema' && SUBSCHEMA_MAP_KEYWORDS.has(key)) next = 'map';
    if (!safeSchema(child, budget, depth + 1, next)) return false;
  }
  return true;
}

/** The public route restores bounded schema documents after authentication and agent authorization. */
export const restoreResponseToolSchemas: RequestHandler = (req, res, next) => {
  const schemas = takeResponseToolParameters(req);
  if (schemas.length > 0) {
    const limits =
      (req as ServerRequest).config?.endpoints?.[EModelEndpoint.agents]
        ?.responsesToolSchemaLimits ?? defaults;
    const budget = { remaining: limits.maxValues, maxDepth: limits.maxDepth };
    for (const { tool, parameters } of schemas) {
      if (!safeSchema(parameters, budget, 0, 'schema')) {
        sendResponsesErrorResponse(
          res,
          400,
          'Invalid function parameter schema, local reference, or schema limit.',
          'invalid_request',
          'invalid_tool_schema',
        );
        return;
      }
      tool.parameters = parameters;
    }
  }
  next();
};
