import { MCP_USER_INPUT_FIELDS } from 'librechat-data-provider';

type Config = Record<string, unknown> | null | undefined;

const editable = new Set(['title', 'description', 'iconPath', 'support_contact']);

/** Every user-input field except the cosmetic allowlist requires CONFIGURE_OBO. */
export function violatesOboLockdown(existing: Config, next: Config): boolean {
  for (const field of MCP_USER_INPUT_FIELDS) {
    if (editable.has(field)) {
      continue;
    }
    const before = existing?.[field];
    const after = next?.[field];
    if (before === undefined && after === undefined) {
      continue;
    }
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      return true;
    }
  }
  return false;
}
