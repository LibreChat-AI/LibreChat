import { ErrorTypes } from 'librechat-data-provider';
import type {
  NextFunction,
  RequestHandler,
  Request as ServerRequest,
  Response as ServerResponse,
} from 'express';
import type { FiltersConfig, MessageFilterPiiConfig } from 'librechat-data-provider';
import type { ProtectionFinding, TextContentFragment } from '../protection/types';
import type { LocatorTraversalReporter } from '../protection/diagnostics';
import type { FoundRule } from '../protection/label';
import {
  contentFilterUninspectableResponse,
  getBlockedOpaqueFileField,
  hasActiveFilePolicy,
  resolveCanonicalFileReferences,
  ContentFilterInputTooLargeError,
  UninspectableFileError,
  type CanonicalFileInspectionFile,
  type GetCanonicalFilesForInspection,
} from '../protection/files';
import {
  ContentTraversalLimitError,
  getContentTraversalFragments,
  isContentTraversalProtected,
  isContentTraversalLimitError,
} from '../protection/adapters/nested';
import { createConfiguredContentInspector } from '../protection/runtime';
import { aggregateAuditFindingsSync } from '../protection/audit';
import { extractFileContent } from '../protection/adapters/submissions';
import { foundRule, withArticle } from '../protection/label';

export interface ContentFilterBlockResponse extends FoundRule {
  readonly error: ErrorTypes.CONTENT_FILTER_BLOCK;
  readonly message: string;
  readonly source: ProtectionFinding['source'];
  readonly field: ProtectionFinding['field'];
}

export function contentFilterBlockResponse(finding: ProtectionFinding): ContentFilterBlockResponse {
  return {
    error: ErrorTypes.CONTENT_FILTER_BLOCK,
    message: `Submitted content contains ${withArticle(finding.label)}. Remove it and try again.`,
    source: finding.source,
    field: finding.field,
    ...foundRule(finding),
  };
}

type MessageBlock =
  | ContentFilterBlockResponse
  | { error: 'message_filter_pii_block'; message: string };

/** Chat and stored message writes share the reply for the original message-only policy. */
export function messageFilterBlockResponse(finding: ProtectionFinding): MessageBlock {
  if (finding.detectorId !== 'legacy-pattern') return contentFilterBlockResponse(finding);
  return {
    error: 'message_filter_pii_block',
    message: `Message contains ${withArticle(finding.label)}. Remove it and try again.`,
  };
}

export function contentFilterModelBoundBlockResponse(
  finding: Pick<ProtectionFinding, 'source' | 'field'>,
): ContentFilterBlockResponse {
  return {
    error: ErrorTypes.CONTENT_FILTER_BLOCK,
    message: 'Submitted content was blocked by content policy.',
    source: finding.source,
    field: finding.field,
  };
}

export class ContentFilterError extends Error {
  public readonly code: ErrorTypes.CONTENT_FILTER_BLOCK = ErrorTypes.CONTENT_FILTER_BLOCK;
  public readonly statusCode = 400;
  public readonly body: ContentFilterBlockResponse;

  readonly #finding: ProtectionFinding;

  get messageBody(): MessageBlock {
    return messageFilterBlockResponse(this.#finding);
  }

  constructor(finding: ProtectionFinding) {
    const body = contentFilterBlockResponse(finding);
    super(body.message);
    this.#finding = finding;
    this.name = 'ContentFilterError';
    this.body = body;
    Object.setPrototypeOf(this, ContentFilterError.prototype);
  }
}

export type ContentPolicyError =
  | ContentFilterError
  | ContentFilterInputTooLargeError
  | ContentTraversalLimitError
  | UninspectableFileError;

export function getContentFilterError(error: unknown): ContentPolicyError | null {
  const isDirectContentFilterError = (candidate: unknown): candidate is ContentPolicyError =>
    candidate instanceof ContentFilterError ||
    candidate instanceof ContentFilterInputTooLargeError ||
    candidate instanceof ContentTraversalLimitError ||
    candidate instanceof UninspectableFileError;
  if (isDirectContentFilterError(error)) {
    return error;
  }
  const cause =
    error instanceof Error ? (error as Error & { readonly cause?: unknown }).cause : undefined;
  return cause !== undefined && cause !== error && isDirectContentFilterError(cause) ? cause : null;
}

export function isContentFilterError(
  error: unknown,
): error is ContentFilterError | ContentTraversalLimitError | UninspectableFileError {
  const policyError = getContentFilterError(error);
  return (
    policyError instanceof ContentFilterError ||
    policyError instanceof ContentTraversalLimitError ||
    policyError instanceof UninspectableFileError
  );
}

export function messageFilterErrorBody(
  error: ContentPolicyError,
): MessageBlock | ContentPolicyError['body'] {
  return error instanceof ContentFilterError ? error.messageBody : error.body;
}

export interface CreateContentFilterOptions {
  readonly blockResponse?: typeof messageFilterBlockResponse;
  readonly messageCount?: number;
  readonly onTraversalFailure?: LocatorTraversalReporter;
  getFilters: (req: ServerRequest) => FiltersConfig | undefined;
  getLegacyPii?: (req: ServerRequest) => MessageFilterPiiConfig | undefined;
  getMessageRoles?: (req: ServerRequest) => readonly (string | undefined)[];
  getOpaqueFileInput?: (req: ServerRequest) => unknown;
  getFiles?: GetCanonicalFilesForInspection;
  extract: (req: ServerRequest) => Iterable<TextContentFragment>;
}

export function createContentFilter(options: CreateContentFilterOptions): RequestHandler {
  const blockResponse = options.blockResponse ?? contentFilterBlockResponse;
  return async function contentFilter(
    req: ServerRequest,
    res: ServerResponse,
    next: NextFunction,
  ): Promise<void> {
    const filters = options.getFilters(req);
    const legacyPii = options.getLegacyPii?.(req);
    const inspector = createConfiguredContentInspector({ filters, legacyPii });
    let opaqueFileInput = options.getOpaqueFileInput?.(req);
    if (inspector == null && opaqueFileInput == null) {
      next();
      return;
    }

    let hydratedFiles: CanonicalFileInspectionFile[] = [];
    if (opaqueFileInput != null && options.getFiles != null && hasActiveFilePolicy(filters)) {
      try {
        const fileInspection = await resolveCanonicalFileReferences({
          messageCount: options.messageCount,
          onTraversalFailure: options.onTraversalFailure,
          filters,
          input: opaqueFileInput,
          user: (
            req as ServerRequest & {
              user?: { id?: string; tenantId?: string | null };
            }
          ).user,
          getFiles: options.getFiles,
        });
        opaqueFileInput = fileInspection.sanitizedInput;
        hydratedFiles = fileInspection.hydratedFiles;
      } catch (error) {
        if (error instanceof UninspectableFileError) {
          res.status(error.statusCode).json(error.body);
          return;
        }
        next(error);
        return;
      }
    }

    const uninspectableField =
      opaqueFileInput == null ? null : getBlockedOpaqueFileField(filters, opaqueFileInput);
    if (uninspectableField != null) {
      res.status(400).json(contentFilterUninspectableResponse(uninspectableField));
      return;
    }
    if (inspector == null) {
      next();
      return;
    }

    let finding: ProtectionFinding | null;
    try {
      const fragments = [...options.extract(req)];
      for (const file of hydratedFiles) {
        fragments.push(...extractFileContent(file));
      }
      finding = aggregateAuditFindingsSync(() => inspector.inspect(fragments));
    } catch (error) {
      if (isContentTraversalLimitError(error)) {
        const partialFragments = [...getContentTraversalFragments(error)];
        for (const file of hydratedFiles) {
          partialFragments.push(...extractFileContent(file));
        }
        const partialFinding = aggregateAuditFindingsSync(() =>
          inspector.inspect(partialFragments),
        );
        if (partialFinding != null) {
          res.status(400).json(blockResponse(partialFinding));
          return;
        }
        if (
          isContentTraversalProtected({
            error,
            filters,
            legacyPii,
            roles: options.getMessageRoles?.(req),
          })
        ) {
          res.status(error.statusCode).json(error.body);
          return;
        }
        next();
        return;
      }
      next(error);
      return;
    }
    if (finding == null) {
      next();
      return;
    }

    res.status(400).json(blockResponse(finding));
  };
}
