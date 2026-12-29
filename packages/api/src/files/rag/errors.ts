export type RagEmbeddingFailureCode = 'RAG_EMBEDDING_REFUSED' | 'RAG_EMBEDDING_OUTCOME_UNKNOWN';

/**
 * A refusal needs a validated no-side-effect receipt, an HTTP status that rejects the request, or
 * a request that never reached the RAG API.
 */
export class RagEmbeddingError extends Error {
  readonly code: RagEmbeddingFailureCode;
  /** The RAG API itself reported the failure, so the upload has finished, whatever it stored. */
  readonly answered: boolean;
  /**
   * The RAG API read the request and turned down this file. Other refusals, such as a service
   * that is down, busy or denies access, say nothing about the file and can pass.
   */
  readonly fileRefused: boolean;

  constructor(
    code: RagEmbeddingFailureCode,
    { answered = false, fileRefused = false }: { answered?: boolean; fileRefused?: boolean } = {},
  ) {
    super(
      code === 'RAG_EMBEDDING_REFUSED'
        ? 'File embedding was refused. You can retry or delete the file.'
        : 'File embedding was not confirmed.',
    );
    this.name = 'RagEmbeddingError';
    this.code = code;
    this.answered = answered;
    this.fileRefused = fileRefused;
  }
}
