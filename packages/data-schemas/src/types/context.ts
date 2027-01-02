/** A context source state on a prompt; `value` null means the source is switched off. */
export interface IContextEntry {
  key: string;
  value: string | null;
  /** When the memories that the value tells of were read. */
  readAt?: Date | string;
}
