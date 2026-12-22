/** A context source state on a prompt; `value` null means the source is switched off. */
export interface IContextEntry {
  key: string;
  value: string | null;
}
