import { setTimeout as pause } from 'timers/promises';

/**
 * Fixed like the reconnects of the connection itself. An operator has nothing to gain here: calls
 * do not need the stream, and the health check of a connection in use starts it again.
 */
const MAX_ATTEMPTS = 5;
const FIRST_PAUSE_MS = 1000;
/** A stream that lived this long was not refused, so the next loss counts as the first. */
const LASTING_MS = 60_000;

/**
 * Keeps one stream of change notices open. A server of protocol revision 2026-07-28 sends them only
 * on such a stream, and nobody opens it again when it ends. After each pause, which doubles, it is
 * tried again; after five failures in a row only when `start` is called once more.
 */
export class ChangeListener {
  private readonly stopped = new AbortController();
  private failures = 0;
  private running = false;
  private missed = false;

  constructor(
    /** Resolves once the server listens; `closed` settles when the stream has ended. */
    private readonly open: () => Promise<{ closed: Promise<unknown> }>,
    /** Changes may have gone unnoticed while no stream was open. It is open again now. */
    private readonly onMissed: () => void,
    private readonly firstPauseMs: number = FIRST_PAUSE_MS,
  ) {}

  /** Does nothing while the stream is open or being opened. */
  start(): void {
    if (this.running || this.stopped.signal.aborted) return;
    this.running = true;
    void this.listen().finally(() => {
      this.running = false;
    });
  }

  /** The stream itself ends with its connection. */
  stop(): void {
    this.stopped.abort();
  }

  private async listen(): Promise<void> {
    const { signal } = this.stopped;
    while (!signal.aborted) {
      try {
        const { closed } = await this.open();
        const openedAt = Date.now();
        if (this.missed) this.onMissed();
        await closed;
        if (Date.now() - openedAt >= LASTING_MS) this.failures = 0;
      } catch {
        /** A server may refuse, or be gone for now. Calls do not need the stream. */
      }
      this.missed = true;
      if (++this.failures > MAX_ATTEMPTS) return;
      const ms = this.firstPauseMs * 2 ** (this.failures - 1);
      await pause(ms, undefined, { signal, ref: false }).catch(() => undefined);
    }
  }
}
