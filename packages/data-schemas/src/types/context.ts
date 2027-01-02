/** A context source state on a prompt; `value` null means the source is switched off. */
export interface IContextEntry {
  key: string;
  value: string | null;
  /** The versions of the memories that the value was made from (`memorySource`). */
  sources?: string[];
}
