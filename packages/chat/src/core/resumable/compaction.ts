import type { Agents } from 'librechat-data-provider';
import type { StreamContext } from './terminal';

export function recordCompaction({ sub, host }: StreamContext, phase: 'queued' | 'started'): void {
  if (sub.generationCreatedAt != null) {
    host.pane.recordCompaction?.(sub.streamId, sub.generationCreatedAt, phase);
  }
}

export function recordCompactionStep(ctx: StreamContext, step: Agents.RunStep): void {
  if (step.summary?.initiatedBy === 'user' && step.summary.inline === true) {
    recordCompaction(ctx, 'started');
  }
}
