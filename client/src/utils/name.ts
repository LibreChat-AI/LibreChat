const PLACEHOLDER = /\{\{user\.name\}\}/g;
/** A line or element that opens on the placeholder, with the punctuation that follows it. */
const OPENING = /(^|>|\n)\{\{user\.name\}\}[,،、，:]?[ \t]*/g;
/** The placeholder with the space and comma that introduce it. */
const INTRODUCED = /[ \t]*[,،、，]?[ \t]*\{\{user\.name\}\}/g;

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Writes the user's name wherever configured text says `{{user.name}}`, exactly as typed: pass
 * `html` when the result is parsed as markup. Without a name the placeholder is dropped with the
 * comma that addressed it, so "Welcome, {{user.name}}!" reads "Welcome!".
 */
export function insertUserName(text: string, name?: string, { html = false } = {}): string {
  if (!name) {
    return text.replace(OPENING, '$1').replace(INTRODUCED, '');
  }

  const value = html ? name.replace(/[&<>"']/g, (char) => ENTITIES[char]) : name;
  return text.replace(PLACEHOLDER, () => value);
}
