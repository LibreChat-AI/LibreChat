import type { Redactor } from '~/agents/credentials/redact';
import type { MCPMethod, MCPResult } from './requests';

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
