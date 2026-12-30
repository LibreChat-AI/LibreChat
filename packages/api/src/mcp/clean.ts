import type { Redactor } from '~/agents/credentials/redact';
import type { MCPMethod, MCPResult } from './requests';

const keys = (list: string) => new Set(list.split(' '));
const TEXT_KEYS = keys('title description $comment markdownDescription deprecationMessage');
const ENUM_KEYS = keys('enumNames enumDescriptions');
const DATA_KEYS = keys('default example examples');
const MAP_KEYS = keys(
  'properties patternProperties $defs definitions dependentSchemas dependencies',
);
const CHILD_KEYS = keys(
  'items prefixItems additionalItems unevaluatedItems contains additionalProperties ' +
    'unevaluatedProperties propertyNames anyOf oneOf allOf not if then else contentSchema',
);

const isObject = (value: unknown): value is object =>
  value !== null && typeof value === 'object' && !ArrayBuffer.isView(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  isObject(value) && !Array.isArray(value);

function wouldChange(value: unknown, redact: Redactor): boolean {
  const stack: object[] = [];
  const check = (entry: unknown): boolean => {
    if (typeof entry === 'string') return redact(entry) !== entry;
    if (typeof entry === 'number') return redact(String(entry)) !== String(entry);
    if (isObject(entry)) stack.push(entry);
    return false;
  };
  if (check(value)) return true;
  if (stack.length === 0) return false;
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) if (check(current[i])) return true;
    } else {
      for (const key of Object.keys(current)) {
        if (redact(key) !== key || check((current as Record<string, unknown>)[key])) return true;
      }
    }
  }
  return false;
}

function cleanEnumTexts(value: unknown, redact: Redactor): unknown {
  if (typeof value === 'string') return String(redact(value));
  if (Array.isArray(value)) {
    return value.map((entry) => (typeof entry === 'string' ? String(redact(entry)) : entry));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, typeof v === 'string' ? String(redact(v)) : v]),
    );
  }
  return value;
}

function cleanSchema(root: unknown, redact: Redactor): void {
  if (!isRecord(root)) return;
  const seen = new WeakSet<object>();
  const stack: Record<string, unknown>[] = [root];
  const push = (entry: unknown): void => {
    if (isRecord(entry)) stack.push(entry);
  };
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (TEXT_KEYS.has(key) && typeof value === 'string') node[key] = String(redact(value));
      else if (ENUM_KEYS.has(key)) node[key] = cleanEnumTexts(value, redact);
      else if (DATA_KEYS.has(key) && wouldChange(value, redact)) delete node[key];
      else if (CHILD_KEYS.has(key)) {
        if (Array.isArray(value)) value.forEach(push);
        else push(value);
      } else if (MAP_KEYS.has(key) && isRecord(value)) Object.values(value).forEach(push);
    }
  }
}

function cleanText(item: { title?: string; description?: string }, redact: Redactor): void {
  if (typeof item.title === 'string') item.title = String(redact(item.title));
  if (typeof item.description === 'string') item.description = String(redact(item.description));
}

/** Only display fields on SDK list entries. The manager handles chat tool results and questions. */
export function cleanList(method: MCPMethod, answer: unknown, redact: Redactor): void {
  switch (method) {
    case 'tools/list':
      for (const tool of (answer as MCPResult<'tools/list'>).tools) {
        cleanText(tool, redact);
        if (tool.annotations) cleanText(tool.annotations, redact);
        cleanSchema(tool.inputSchema, redact);
        cleanSchema(tool.outputSchema, redact);
      }
      break;
    case 'prompts/list':
      for (const prompt of (answer as MCPResult<'prompts/list'>).prompts) {
        cleanText(prompt, redact);
        for (const arg of prompt.arguments ?? []) cleanText(arg, redact);
      }
      break;
    case 'resources/list':
      for (const resource of (answer as MCPResult<'resources/list'>).resources) {
        cleanText(resource, redact);
      }
      break;
    case 'resources/templates/list':
      for (const template of (answer as MCPResult<'resources/templates/list'>).resourceTemplates) {
        cleanText(template, redact);
      }
      break;
  }
}
