import { extractEnvVariable } from 'librechat-data-provider';
import { decisionPreset } from '@librechat/agents/decisions';
import type { TToolRating } from 'librechat-data-provider';

/** Where tool calls are sent to be rated, as written: the setting, or the provider's own address. */
export function getRatingAddress(settings?: Partial<TToolRating>): string {
  const preset = decisionPreset(settings?.provider ?? 'openrouter');
  return settings?.baseURL?.trim() || (preset?.baseURL ?? '');
}

/** A setting with its variables read, or nothing when it is blank or a variable is not set. */
export function readSetting(value?: string): string | undefined {
  const text = extractEnvVariable(value ?? '').trim();
  return text === '' || text.includes('${') ? undefined : text;
}
