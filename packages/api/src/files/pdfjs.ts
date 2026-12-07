import { createRequire } from 'node:module';
import type {
  DocumentInitParameters,
  PDFDocumentLoadingTask,
} from 'pdfjs-dist/types/src/display/api';

interface PdfJsModule {
  getDocument: (src: DocumentInitParameters) => PDFDocumentLoadingTask;
}

let cachedModule: PdfJsModule | undefined;

/**
 * Loads `pdfjs-dist`'s ESM entry through Node's native `require(esm)` boundary so callers
 * can import it statically without Jest's CJS VM rejecting `import.meta.url` or eagerly
 * loading native canvas bindings when PDF page counting is unused.
 */
function loadPdfJs(): PdfJsModule {
  if (!cachedModule) {
    const builtinModule = process.getBuiltinModule?.('module');
    const nodeRequire = (builtinModule?.createRequire ?? createRequire)(__filename);
    cachedModule = nodeRequire('pdfjs-dist/legacy/build/pdf.mjs') as PdfJsModule;
  }
  return cachedModule;
}

export const pdfjs = {
  getDocument(params: DocumentInitParameters): PDFDocumentLoadingTask {
    return loadPdfJs().getDocument(params);
  },
};
