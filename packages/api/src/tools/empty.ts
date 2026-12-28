const dropsEmptyKey: unique symbol = Symbol.for('librechat.mcpDropsEmptyArgs');

type EmptyArgsTool = { [dropsEmptyKey]?: true };

/** Records that the server of a tool does not get its optional arguments that are empty. */
export function bindDropsEmptyArgs(tool: object): void {
  (tool as EmptyArgsTool)[dropsEmptyKey] = true;
}

export const dropsEmptyArgs = (tool: object): boolean =>
  (tool as EmptyArgsTool)[dropsEmptyKey] === true;
