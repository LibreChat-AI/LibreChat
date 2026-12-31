import type { KeyboardEvent } from 'react';

/** A browser presses a button again for as long as Enter is held on it. The key counts once, also
 *  where the first press changed what the button does. */
export const ignoreHeld = (event: KeyboardEvent): void => {
  if (event.repeat && event.key === 'Enter' && event.target instanceof HTMLButtonElement) {
    event.preventDefault();
  }
};

/** Two presses this near to each other are the two halves of a double click. */
const DOUBLE_MS = 350;

/** When something was last decided, by call and by stop. Kept outside the card, which may be drawn
 *  anew between the two halves. */
const pressed = new Map<string, number>();

/** Whether a press is the second half of one that has counted already. An answer can fail at once,
 *  and Undo stands where Approve stood, so it would send twice or take back the first half. */
export const isAgain = (key: string): boolean =>
  performance.now() - (pressed.get(key) ?? -DOUBLE_MS) < DOUBLE_MS;

/** Whether a click is the second half of a double click whose first half decided something in this
 *  stop. A row that is decided can get lower, so the one below it moves under the pointer. */
export const isEcho = ({ detail }: { detail: number }, actionId: string): boolean =>
  detail > 1 && isAgain(actionId);

export const press = (...keys: string[]): void =>
  keys.forEach((key) => pressed.set(key, performance.now()));

/** Something else was pressed since. */
export const release = (key: string): void => void pressed.delete(key);

/** Takes one press for the answer to a call or a question that is given outside a card that knows
 *  its presses, or says that it is the second half of one. */
export function claimPress(actionId: string, part = 'answer'): boolean {
  const own = `${actionId}:${part}`;
  if (isAgain(own)) return false;
  press(own, actionId);
  return true;
}
