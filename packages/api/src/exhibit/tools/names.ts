/** Apart from the tools themselves, because the lists below are needed while modules load. */
export const CREATE_ARTIFACT = 'create_artifact';
export const UPDATE_ARTIFACT = 'update_artifact';
export const READ_ARTIFACT = 'read_artifact';
export const LIST_ARTIFACTS = 'list_artifacts';
export const INSPECT_ARTIFACT = 'inspect_artifact';
export const ARTIFACT_GUIDE = 'artifact_guide';

/** Their arguments are whole files, and running one twice or too early would publish. */
export const ARTIFACT_WRITE_TOOL_NAMES: readonly string[] = [CREATE_ARTIFACT, UPDATE_ARTIFACT];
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
