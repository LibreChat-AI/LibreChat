/** Sent to the document right before something in a message takes its height, long after its reply. */
export const LATE = 'messages:late';

/** Says so. A reader who is at the end of the thread is then kept there. */
export const announceLate = (): void => void document.dispatchEvent(new Event(LATE));
