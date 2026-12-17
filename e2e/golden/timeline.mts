/** Where a step was seen. All three live in the test process, so their order is real. */
export type Source = 'client' | 'provider' | 'mcp';

export interface Step {
  source: Source;
  name: string;
}

/** Holds whoever waits on it until the test opens it. */
export class Gate {
  readonly opened: Promise<void>;
  open: () => void = () => {};

  constructor() {
    this.opened = new Promise((resolve) => {
      this.open = resolve;
    });
  }
}

/** The one ordered list of what the caller, the provider and the MCP servers saw. */
export class Timeline {
  steps: Step[] = [];
  private waiters = new Set<() => void>();

  add(source: Source, name: string): void {
    this.steps.push({ source, name });
    for (const wake of [...this.waiters]) wake();
  }

  clear(): void {
    this.steps = [];
  }

  count(source: Source, name?: string): number {
    return this.steps.filter(
      (step) => step.source === source && (name === undefined || step.name === name),
    ).length;
  }

  /** Resolves once the source has taken the step, which may already have happened. */
  async reached(source: Source, name: string, times = 1, timeoutMs = 20_000): Promise<void> {
    if (this.count(source, name) >= times) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new Error(`${source} never reached "${name}" (${times}x): ${this.print()}`));
      }, timeoutMs);
      const check = () => {
        if (this.count(source, name) < times) return;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve();
      };
      this.waiters.add(check);
    });
  }

  /** Whether the source takes the step within a few seconds. */
  async saw(source: Source, name: string): Promise<boolean> {
    try {
      await this.reached(source, name, 1, 5_000);
      return true;
    } catch {
      return false;
    }
  }

  print(): string {
    return this.steps.map((step) => `${step.source}:${step.name}`).join(' → ') || '(nothing)';
  }
}
