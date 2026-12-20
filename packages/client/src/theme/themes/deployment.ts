import {
  isBundledThemeName,
  libreChatTheme,
  validateThemeDefinition,
} from 'librechat-data-provider';
import type { BundledThemeName, ThemeDefinition } from 'librechat-data-provider';
import { clickHouseTheme } from './clickhouse';
import { snbTheme } from './snb';

export const bundledThemes: Readonly<Record<BundledThemeName, ThemeDefinition>> = {
  librechat: libreChatTheme,
  clickhouse: clickHouseTheme,
  snb: snbTheme,
};

/** Reads deployment theme data without applying it or touching browser storage. */
export function resolveDeploymentTheme(value: unknown): ThemeDefinition | undefined {
  if (typeof value === 'string') {
    return isBundledThemeName(value) ? bundledThemes[value] : undefined;
  }
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return;
  const definition = value as ThemeDefinition;
  return validateThemeDefinition(definition).length === 0 ? definition : undefined;
}
