import type { Page } from '@playwright/test';

const MARK = '[display] ';

export interface Trace {
  /** Every step so far, with the milliseconds since the trace began. */
  steps: string[];
  note: (step: string) => void;
}

/** Runs in every frame before its own scripts. */
function watch(mark: string): void {
  const outer = window.parent === window.top ? 'page around the artifact' : 'artifact';
  const where = window === window.top ? 'panel' : outer;
  const say = (step: string) => console.debug(`${mark}${where} ${step}`);
  const hear = ({ data }: MessageEvent) => data?.method && say(`received ${data.method}`);
  say('started');
  window.addEventListener('message', hear);
  window.addEventListener('load', () => say('loaded'));
  window.addEventListener('exhibit-drawn', () => say('is drawn'));
  window.addEventListener('error', ({ message }) => say(`has an error: ${message}`));
  window.addEventListener('unhandledrejection', ({ reason }) => say(`has an error: ${reason}`));

  const port = MessagePort.prototype;
  const { postMessage } = port;
  port.postMessage = function (this: MessagePort, ...args: unknown[]) {
    const [message] = args;
    if (message instanceof Object && 'method' in message) {
      say(`sends ${message.method}`);
    }
    Reflect.apply(postMessage, this, args);
  };
  const onmessage = Object.getOwnPropertyDescriptor(port, 'onmessage');
  Object.defineProperty(port, 'onmessage', {
    ...onmessage,
    set(this: MessagePort, handler: (event: MessageEvent) => void) {
      onmessage?.set?.call(this, (event: MessageEvent) => {
        hear(event);
        handler.call(this, event);
      });
    },
  });
}

/**
 * Notes how far an artifact gets on its way into the panel, for a failure that is only seen in CI.
 * Call it before the tab goes to its page, and print the steps when a check fails.
 */
export async function traceDisplay(tab: Page, file: RegExp): Promise<Trace> {
  const steps: string[] = [];
  const start = Date.now();
  const note = (step: string) => {
    steps.push(`${String(Date.now() - start).padStart(6)} ms  ${step}`);
  };
  tab.on('console', (message) => {
    const text = message.text();
    if (text.startsWith(MARK)) {
      note(text.slice(MARK.length));
    }
  });
  tab.on('request', (request) => file.test(request.url()) && note('file requested'));
  tab.on('requestfinished', (request) => file.test(request.url()) && note('file loaded'));
  tab.on('requestfailed', (request) => {
    const name = new URL(request.url()).pathname.split('/').pop();
    note(`${name} failed: ${request.failure()?.errorText}`);
  });
  await tab.addInitScript(watch, MARK);
  return { steps, note };
}
