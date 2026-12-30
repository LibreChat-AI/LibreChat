import { FileText } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLocalize } from '@librechat/client';
import type { TMessage } from 'librechat-data-provider';

/** Names of PDFs sent to OpenAI whose page images were dropped past page 150. */
export function getPdfImageLimitFiles(message?: TMessage | null): string[] {
  const value = message?.metadata?.pdfImageLimit;
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const item of value) {
    let raw: unknown;
    if (typeof item === 'string') raw = item;
    else if (item && typeof item === 'object') raw = (item as { filename?: unknown }).filename;
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

type ListFormatterCtor = new (
  locale?: string,
  options?: { type?: 'conjunction' | 'disjunction' | 'unit' },
) => { format(values: Iterable<string>): string };

function formatNames(names: readonly string[], language?: string): string {
  const quoted = names.map((name) => `"${name}"`);
  const ListFormat = Reflect.get(Intl, 'ListFormat') as ListFormatterCtor | undefined;
  if (typeof ListFormat !== 'function') return quoted.join(', ');
  try {
    return new ListFormat(language || undefined, { type: 'conjunction' }).format(quoted);
  } catch {
    return quoted.join(', ');
  }
}

/** Muted note under a reply whose OpenAI request carried PDF(s) longer than 150 pages. */
export default function PdfImageLimitNotice({
  message,
}: {
  message: TMessage;
}): React.ReactElement | null {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const files = getPdfImageLimitFiles(message);
  if (files.length === 0) return null;
  const text =
    files.length === 1
      ? localize('com_ui_pdf_image_page_limit_note', { 0: files[0] })
      : localize('com_ui_pdf_image_page_limit_note_many', {
          0: formatNames(files, i18n.language),
        });
  return (
    <div className="text-text-secondary my-1 flex items-start gap-2 text-xs">
      <FileText className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <p className="text-pretty wrap-anywhere">{text}</p>
    </div>
  );
}
