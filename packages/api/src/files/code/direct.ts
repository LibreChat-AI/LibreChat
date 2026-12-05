import type { CodeOutputProcessorDeps, CodeOutputProcessorInput } from './process';
import type { CodeOutputArtifact, PreparedCodeOutputEntry } from './preflight';
import type { ExtractionLifetime } from '../extraction/lifetime';
import type { CodeOutputResult } from './publication';
import { withExtractionLifetime } from '../extraction/lifetime';

type Request = CodeOutputProcessorInput['req'];
type Identity = Pick<CodeOutputProcessorInput, 'messageId' | 'toolCallId' | 'conversationId'>;

/** Owns inspection and storage for direct tool output until the foreground request closes. */
export function createDirectCodeOutput({
  req,
  response,
  preflight,
  process,
  schedulePreview,
  reportFailure,
}: {
  req: Request;
  response: ExtractionLifetime['response'];
  preflight: (input: {
    req: Request;
    artifact: CodeOutputArtifact;
    signal: AbortSignal;
  }) => Promise<PreparedCodeOutputEntry[]>;
  process: (
    input: Omit<CodeOutputProcessorInput, 'session_id'> & { session_id?: string },
  ) => Promise<CodeOutputResult | null>;
  schedulePreview: NonNullable<CodeOutputProcessorDeps['schedulePreview']>;
  reportFailure: (message: string) => void;
}): {
  prepare: (artifact: CodeOutputArtifact) => Promise<PreparedCodeOutputEntry[]>;
  persist: (
    entries: readonly PreparedCodeOutputEntry[],
    identity: Identity,
  ) => Promise<CodeOutputResult['file'][]>;
} {
  const owner = { request: req, response, deadlineMs: false as const };
  return {
    prepare: (artifact: CodeOutputArtifact) =>
      withExtractionLifetime(owner, (signal) => preflight({ req, artifact, signal })),
    persist: (entries: readonly PreparedCodeOutputEntry[], identity: Identity) =>
      withExtractionLifetime(owner, async (signal) => {
        const attachments: Array<CodeOutputResult['file']> = [];
        for (const { file, sessionId, preparedBuffer, downloadFallback } of entries) {
          signal.throwIfAborted();
          try {
            const result = await process({
              ...identity,
              req,
              id: file.id,
              name: file.name,
              session_id: sessionId,
              preparedBuffer,
              downloadFallback,
              signal,
            });
            const stored = result?.file ?? null;
            if (result?.finalize && stored && 'file_id' in stored) {
              schedulePreview({
                finalize: result.finalize,
                fileId: stored.file_id,
                previewRevision: result.previewRevision,
              });
            }
            attachments.push(stored);
          } catch {
            signal.throwIfAborted();
            reportFailure('Error processing code output');
            attachments.push(null);
          }
        }
        signal.throwIfAborted();
        return attachments;
      }),
  };
}
