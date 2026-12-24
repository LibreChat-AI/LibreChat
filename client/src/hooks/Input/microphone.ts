/**
 * The one taking the page's microphone. There is one to listen to, so one take at a time: with
 * the browser's recognizer a second one would be handed the first one's words, and with a
 * recorder both would run until each was stopped.
 */
let holder: object | null = null;

/** False while somebody else is recording. */
export function claimMicrophone(owner: object): boolean {
  if (holder != null && holder !== owner) {
    return false;
  }
  holder = owner;
  return true;
}

export function releaseMicrophone(owner: object): void {
  if (holder === owner) {
    holder = null;
  }
}

export const isMicrophoneFree = (owner: object): boolean => holder == null || holder === owner;
