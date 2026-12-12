/**
 * Names the optional command result fields this caller validates. Code API returns such a field
 * only to a caller that lists it, and a server that predates the header ignores it.
 */
export const COMMAND_RESULT_FEATURE_HEADERS: Readonly<Record<string, string>> = {
  'X-LibreChat-Workspace-Result-Features': 'resources',
};

/** What a command used, as its worker measured it. A figure the worker could not measure is absent. */
export interface WorkspaceCommandResources {
  durationMs?: number;
  cpuMs?: number;
  peakMemoryBytes?: number;
  /** True when the kernel killed the command for memory, false when it did not, absent when unknown. */
  oomKilled?: boolean;
}

const KIBIBYTE = 1024;
const MEBIBYTE = 1024 * KIBIBYTE;
const GIBIBYTE = 1024 * MEBIBYTE;

function isCount(value: unknown): boolean {
  return (
    value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  );
}

/** A known figure must be well formed; a field a newer worker adds is ignored, not refused. */
export function isCommandResources(value: unknown): value is WorkspaceCommandResources {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const durationMs = 'durationMs' in value ? value.durationMs : undefined;
  const cpuMs = 'cpuMs' in value ? value.cpuMs : undefined;
  const peakMemoryBytes = 'peakMemoryBytes' in value ? value.peakMemoryBytes : undefined;
  const oomKilled = 'oomKilled' in value ? value.oomKilled : undefined;
  return (
    isCount(durationMs) &&
    isCount(cpuMs) &&
    isCount(peakMemoryBytes) &&
    (oomKilled === undefined || typeof oomKilled === 'boolean')
  );
}

/** `850 ms`, `12.3 s`, `5m 0s`, `1h 2m`. */
export function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${durationMs} ms`;
  const tenths = Math.round(durationMs / 100);
  if (tenths < 600) return `${tenths / 10} s`;
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** `640 KB`, `512 MB`, `3.1 GB`, in binary units. */
export function formatMemory(bytes: number): string {
  if (bytes < MEBIBYTE) return `${Math.round(bytes / KIBIBYTE)} KB`;
  if (bytes < GIBIBYTE) return `${Math.round(bytes / MEBIBYTE)} MB`;
  return `${(bytes / GIBIBYTE).toFixed(1)} GB`;
}
