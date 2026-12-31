/** Receives each file whose content went into the prompt. */
export type SentAttachmentHandler = (file: { file_id?: string }, notice?: 'pdfGaps') => void;

/** Symbols keep the prompt's file IDs and page notices out of the serialized message. */
export const sentFileIds: unique symbol = Symbol('sentFileIds');
export const sentPdfNotices: unique symbol = Symbol('sentPdfNotices');
export type SentFiles = { [sentFileIds]?: Set<string>; [sentPdfNotices]?: Set<string> };

/** Notes on a message which of its files went into the prompt. */
export function noteSentFiles(message: SentFiles): SentAttachmentHandler {
  return ({ file_id }, notice) => {
    if (!file_id) return;
    (message[sentFileIds] ??= new Set()).add(file_id);
    if (notice === 'pdfGaps') (message[sentPdfNotices] ??= new Set()).add(file_id);
  };
}
