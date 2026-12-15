import type { Chat } from './scenarios';

const LIMIT_MS = 15_000;
const STILL_MS = 150;

/** Waits for an element of the panel to exist and accept a click. */
function find<T extends HTMLElement>(
  root: HTMLElement,
  selector: string,
  signal: AbortSignal,
  accept: (element: T) => boolean = () => true,
): Promise<T> {
  const read = () => [...root.querySelectorAll<T>(selector)].find(accept);
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => stop(new Error(`The panel never drew ${selector}`)), LIMIT_MS);
    signal.addEventListener('abort', () => stop(signal.reason), { once: true });
    function stop(reason: unknown): void {
      observer.disconnect();
      clearTimeout(timer);
      reject(reason);
    }
    function check(): void {
      const element = read();
      if (!element) return;
      observer.disconnect();
      clearTimeout(timer);
      resolve(element);
    }
    observer.observe(root, { subtree: true, childList: true, attributes: true });
    check();
  });
}

/** Waits until the panel has changed nothing for a moment. */
function still(root: HTMLElement, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      observer.disconnect();
      resolve();
    };
    let timer = setTimeout(done, STILL_MS);
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(done, STILL_MS);
    });
    signal.addEventListener(
      'abort',
      () => {
        observer.disconnect();
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
    observer.observe(root, { subtree: true, childList: true, attributes: true });
  });
}

/** Types as a reader does: React follows the field's own setter and the input event. */
function type(field: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Takes a panel to its scenario through its own controls, since it has no prop that opens a
 * conversation: the chat is picked from the history list and the turn is sent from the composer.
 * Once the package exports a controller, this becomes calls to it.
 */
export async function drive(
  root: HTMLElement,
  { title, messages, prompt, send, joinAt, expand }: Chat,
  signal: AbortSignal,
): Promise<void> {
  if (messages.length > 0) {
    const row = await find(root, 'li > button', signal, (row) => row.textContent === title);
    row.click();
    await find(root, '.message-render', signal);
  }
  if (joinAt != null) return;
  const picker = await find<HTMLButtonElement>(
    root,
    '[data-testid="chat-agent-picker"]',
    signal,
    (picker) => !picker.disabled,
  );
  picker.click();
  (await find(root, '[role="menuitemradio"]', signal)).click();
  const closed = (button: HTMLElement) => button.getAttribute('aria-expanded') === 'false';
  const chosen = await find(root, '[data-testid="chat-agent-picker"]', signal, closed);
  /* The closed menu hands its focus back to the picker, which then shows its tooltip. */
  chosen.blur();
  if (expand) {
    /* Every row mounts again once the chat behind them is attached, which closes its cards. */
    await still(root, signal);
    const named = (card: HTMLElement) => card.textContent?.includes(expand) === true;
    (await find(root, '.message-render [aria-expanded="false"]', signal, named)).click();
  }
  if (!send) return;
  /* The composer mounts again once the chat behind it is attached, which drops what was typed
     before, so the field is filled whenever it is found empty. */
  const submit = await find<HTMLButtonElement>(
    root,
    'button[aria-label="Send message"]',
    signal,
    (button) => {
      const field = root.querySelector('textarea');
      if (field && field.value === '') type(field, prompt);
      return !button.disabled;
    },
  );
  submit.click();
}
