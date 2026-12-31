import {
  READ_ARTIFACT,
  ARTIFACT_GUIDE,
  LIST_ARTIFACTS,
  CREATE_ARTIFACT,
  UPDATE_ARTIFACT,
  INSPECT_ARTIFACT,
} from 'librechat-data-provider';

/** Apart from the tools themselves, because the lists below are needed while modules load. */
export {
  READ_ARTIFACT,
  ARTIFACT_GUIDE,
  LIST_ARTIFACTS,
  CREATE_ARTIFACT,
  UPDATE_ARTIFACT,
  INSPECT_ARTIFACT,
};

/** Their arguments are whole files, and running one twice or too early would publish. */
export const ARTIFACT_WRITE_TOOL_NAMES: readonly string[] = [CREATE_ARTIFACT, UPDATE_ARTIFACT];

/** The workspace files that a call of one of these tools copies. Other calls copy none. */
export function listCopiedPaths(name: string, args?: Record<string, unknown>): string[] {
  const files = ARTIFACT_WRITE_TOOL_NAMES.includes(name) ? args?.from_workspace : undefined;
  return Array.isArray(files)
    ? files.flatMap((file: { path?: unknown } | null) =>
        typeof file?.path === 'string' ? [file.path] : [],
      )
    : [];
}

/** What a scheduled run may use on the strength of the marker alone. */
export const ARTIFACT_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  READ_ARTIFACT,
  LIST_ARTIFACTS,
  INSPECT_ARTIFACT,
  ARTIFACT_GUIDE,
]);
export const ARTIFACT_TOOL_NAMES: readonly string[] = [
  ...ARTIFACT_WRITE_TOOL_NAMES,
  ...ARTIFACT_READ_TOOL_NAMES,
];
