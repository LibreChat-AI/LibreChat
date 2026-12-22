import {
  EToolResources,
  FileContext,
  canToolResourceConsume,
  hasToolResourceDestination,
} from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';

/** A stored record types its context as a plain string. */
type ConsumedFile = Partial<Pick<TFile, 'file_id' | 'metadata' | 'embedded' | 'type'>> & {
  context?: string | null;
};

/** No destination was named for this file, so no tool was declined: an upload that made no
 *  choice, or an image a tool generated, which never passes through the chooser. */
export function isDestinationUnchosen(file: ConsumedFile): boolean {
  return (
    file.metadata?.destinationChosen === false || file.context === FileContext.image_generation
  );
}

/** Whether the code environment can consume this file: standard code MIME types,
 *  or an MCP-transferred attachment explicitly admitted for code execution. */
export function canConsumeCodeFile(file: ConsumedFile): boolean {
  return (
    canToolResourceConsume(EToolResources.execute_code, file.type ?? '') ||
    (file.metadata?.codeDestination === true && file.metadata?.mcpFileTransfer != null)
  );
}

/** Chooser declines remain declines; cleanup does not erase destination intent. */
export function allowsFileResource(
  file: ConsumedFile,
  resource: EToolResources,
  membership?: ReadonlyMap<EToolResources, ReadonlySet<string>>,
): boolean {
  return (
    isDestinationUnchosen(file) ||
    membership?.get(resource)?.has(file.file_id ?? '') === true ||
    hasToolResourceDestination(file, resource)
  );
}
