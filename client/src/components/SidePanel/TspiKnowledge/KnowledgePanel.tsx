import { useId, useRef, useState } from 'react';
import { FileUp } from 'lucide-react';
import {
  Input,
  Label,
  Button,
  Spinner,
  Checkbox,
  Dropdown,
  useToastContext,
} from '@librechat/client';
import type { TTspiKnowledgeItem } from 'librechat-data-provider';
import {
  useGetStartupConfig,
  useTspiMyKnowledgeQuery,
  useUploadTspiKnowledgeMutation,
} from '~/data-provider';
import { tspiUploadErrorKey } from '~/utils/tspi';
import { useAuthContext, useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';

const KINDS = ['research', 'guideline', 'module', 'product', 'safety', 'dosing', 'faq', 'doc'];
const EVIDENCE_LEVELS = ['unrated', 'official', 'monograph', 'reference', 'external', 'registry'];
const ACCEPT =
  '.pdf,.docx,.md,.txt,.png,.jpg,.jpeg,application/pdf,text/markdown,text/plain,image/png,image/jpeg';
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const CITATION_FIELDS = ['authors', 'year', 'publisher', 'doi', 'url'] as const;
/** The same limits as the server's citation check (packages/api/src/tspi/upload.ts). */
const CITATION_MAX: Record<(typeof CITATION_FIELDS)[number], number> = {
  authors: 500,
  year: 4,
  publisher: 300,
  doi: 200,
  url: 1000,
};

type Citation = Record<(typeof CITATION_FIELDS)[number], string>;

const EMPTY_CITATION: Citation = { authors: '', year: '', publisher: '', doi: '', url: '' };

const STAGE_KEYS: Record<string, TranslationKeys> = {
  queued: 'com_tspi_knowledge_stage_queued',
  processing: 'com_tspi_knowledge_stage_processing',
  review: 'com_tspi_knowledge_stage_review',
  published: 'com_tspi_knowledge_stage_published',
  rejected: 'com_tspi_knowledge_stage_rejected',
  failed: 'com_tspi_knowledge_stage_failed',
  retired: 'com_tspi_knowledge_stage_retired',
  deleted: 'com_tspi_knowledge_stage_deleted',
};

const STAGE_TONE: Record<string, string> = {
  published: 'text-text-primary',
  rejected: 'text-text-destructive',
  failed: 'text-text-destructive',
};

/** The form body for TspiChat's knowledge route: the file plus the route's own field names. */
export function knowledgeForm(input: {
  file: File;
  title: string;
  kind: string;
  citation: Citation;
  collection?: string;
  evidenceLevel?: string;
}): FormData {
  const form = new FormData();
  form.append('title', input.title.trim());
  form.append('kind', input.kind);
  form.append('attestedNoPatientData', 'true');
  const citation = Object.fromEntries(
    Object.entries(input.citation)
      .map(([key, value]) => [key, value.trim()])
      .filter(([, value]) => value),
  );
  if (Object.keys(citation).length) {
    form.append('citation', JSON.stringify(citation));
  }
  if (input.collection) {
    form.append('collection', input.collection);
  }
  if (input.evidenceLevel) {
    form.append('evidenceLevel', input.evidenceLevel);
  }
  form.append('file', input.file, input.file.name);
  return form;
}

function MyUploads({ items }: { items: TTspiKnowledgeItem[] }) {
  const localize = useLocalize();
  if (!items.length) {
    return <p className="text-sm text-text-secondary">{localize('com_tspi_knowledge_none')}</p>;
  }
  return (
    <ul className="space-y-2" aria-label={localize('com_tspi_knowledge_mine')}>
      {items.map((item) => {
        const stageKey = STAGE_KEYS[item.stage];
        return (
          <li key={item.id} className="rounded-lg border border-border-light p-2 text-sm">
            <div className="flex items-start justify-between gap-2">
              <span className="break-words font-medium text-text-primary">{item.title}</span>
              <span
                className={`shrink-0 text-xs ${STAGE_TONE[item.stage] ?? 'text-text-secondary'}`}
              >
                {stageKey ? localize(stageKey) : item.stage}
              </span>
            </div>
            <div className="text-xs text-text-secondary">
              {localize('com_tspi_knowledge_version', { 0: String(item.version) })} ·{' '}
              {localize(`com_tspi_knowledge_kind_${item.kind}` as TranslationKeys)}
            </div>
            {item.needsPhiAck && (
              <p className="mt-1 text-xs text-text-warning">
                {localize('com_tspi_knowledge_phi_flag')}
              </p>
            )}
            {item.reviewReason && (
              <p className="mt-1 text-xs text-text-secondary">
                {localize('com_tspi_knowledge_reviewer_note', { 0: item.reviewReason })}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * "Add to TSPI knowledge" (M15): a doctor's or reviewer's upload straight from the side panel,
 * without asking the assistant. The file goes to TspiChat's knowledge route and on to the TSPI
 * Brain; it is never sent to the model. A doctor's upload waits for a knowledge reviewer.
 */
export default function KnowledgePanel() {
  const localize = useLocalize();
  const fieldId = useId();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const { data: startupConfig } = useGetStartupConfig();
  const fileInput = useRef<HTMLInputElement>(null);
  const isReviewer = user?.tspiRole === 'reviewer';
  const maxBytes = startupConfig?.tspiUploadMaxBytes ?? DEFAULT_MAX_BYTES;

  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState('research');
  const [citation, setCitation] = useState<Citation>(EMPTY_CITATION);
  const [collection, setCollection] = useState('approved');
  const [evidenceLevel, setEvidenceLevel] = useState('unrated');
  const [attested, setAttested] = useState(false);

  const mine = useTspiMyKnowledgeQuery();
  const upload = useUploadTspiKnowledgeMutation();

  const tooLarge = file != null && file.size > maxBytes;
  const canUpload =
    file != null && !tooLarge && title.trim() !== '' && attested && !upload.isLoading;

  const reset = () => {
    setFile(null);
    setTitle('');
    setCitation(EMPTY_CITATION);
    setAttested(false);
    if (fileInput.current) {
      fileInput.current.value = '';
    }
  };

  const submit = () => {
    if (!canUpload || file == null) {
      return;
    }
    const form = knowledgeForm({
      file,
      title,
      kind,
      citation,
      ...(isReviewer ? { collection, evidenceLevel } : {}),
    });
    upload.mutate(form, {
      onSuccess: (receipt) => {
        showToast({
          message: localize(
            receipt.duplicate
              ? 'com_tspi_knowledge_duplicate'
              : 'com_ui_tspi_upload_knowledge_sent',
          ),
          status: 'success',
        });
        reset();
      },
      onError: (error) =>
        showToast({ message: localize(tspiUploadErrorKey(error)), status: 'error' }),
    });
  };

  const kindOptions = KINDS.map((value) => ({
    value,
    label: localize(`com_tspi_knowledge_kind_${value}` as TranslationKeys),
  }));

  return (
    <div
      role="region"
      aria-label={localize('com_tspi_knowledge_title')}
      className="flex h-full w-full flex-col overflow-y-auto px-3 pb-3 pt-2"
    >
      <h2 className="text-sm font-medium text-text-primary">
        {localize('com_tspi_knowledge_title')}
      </h2>
      <p className="mb-3 mt-1 text-xs text-text-secondary">
        {localize(isReviewer ? 'com_tspi_knowledge_intro_reviewer' : 'com_tspi_knowledge_intro')}
      </p>

      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="flex flex-col gap-1">
          <input
            ref={fileInput}
            id={`${fieldId}-file`}
            type="file"
            accept={ACCEPT}
            className="sr-only"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
          <Button
            type="button"
            variant="outline"
            className="justify-start gap-2"
            aria-describedby={`${fieldId}-file-note`}
            onClick={() => fileInput.current?.click()}
          >
            <FileUp className="h-4 w-4" aria-hidden="true" />
            <span className="truncate">
              {file ? file.name : localize('com_tspi_knowledge_choose')}
            </span>
          </Button>
          <p id={`${fieldId}-file-note`} className="text-xs text-text-secondary">
            {tooLarge
              ? localize('com_ui_tspi_upload_too_large')
              : localize('com_tspi_knowledge_types', {
                  0: String(Math.round(maxBytes / (1024 * 1024))),
                })}
          </p>
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor={`${fieldId}-title`}>{localize('com_tspi_knowledge_field_title')}</Label>
          <Input
            id={`${fieldId}-title`}
            value={title}
            maxLength={300}
            required
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>

        <div className="flex flex-col gap-1">
          <Label id={`${fieldId}-kind`}>{localize('com_tspi_knowledge_field_kind')}</Label>
          <Dropdown
            value={kind}
            aria-labelledby={`${fieldId}-kind`}
            variant="field"
            onChange={(value) => setKind(value)}
            options={kindOptions}
          />
        </div>

        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm text-text-primary">
            {localize('com_tspi_knowledge_source')}
          </legend>
          {CITATION_FIELDS.map((field) => (
            <div key={field} className="flex flex-col gap-1">
              <Label htmlFor={`${fieldId}-${field}`} className="text-xs text-text-secondary">
                {localize(`com_tspi_knowledge_field_${field}` as TranslationKeys)}
              </Label>
              <Input
                id={`${fieldId}-${field}`}
                value={citation[field]}
                maxLength={CITATION_MAX[field]}
                inputMode={field === 'year' ? 'numeric' : undefined}
                placeholder={field === 'url' ? 'https://' : undefined}
                onChange={(event) => setCitation({ ...citation, [field]: event.target.value })}
              />
            </div>
          ))}
        </fieldset>

        {isReviewer && (
          <div className="grid grid-cols-2 gap-2">
            <div className="flex flex-col gap-1">
              <Label id={`${fieldId}-collection`}>
                {localize('com_tspi_knowledge_field_collection')}
              </Label>
              <Dropdown
                value={collection}
                aria-labelledby={`${fieldId}-collection`}
                variant="field"
                onChange={(value) => setCollection(value)}
                options={[
                  { value: 'approved', label: localize('com_tspi_knowledge_collection_approved') },
                  { value: 'external', label: localize('com_tspi_knowledge_collection_external') },
                ]}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label id={`${fieldId}-evidence`}>
                {localize('com_tspi_knowledge_field_evidence')}
              </Label>
              <Dropdown
                value={evidenceLevel}
                aria-labelledby={`${fieldId}-evidence`}
                variant="field"
                onChange={(value) => setEvidenceLevel(value)}
                options={EVIDENCE_LEVELS.map((value) => ({ value, label: value }))}
              />
            </div>
          </div>
        )}

        <div className="flex items-start gap-2">
          <Checkbox
            id={`${fieldId}-attest`}
            checked={attested}
            aria-labelledby={`${fieldId}-attest-label`}
            onCheckedChange={(checked) => setAttested(checked === true)}
          />
          <label
            id={`${fieldId}-attest-label`}
            htmlFor={`${fieldId}-attest`}
            className="text-xs text-text-primary"
          >
            {localize('com_tspi_knowledge_attest')}
          </label>
        </div>

        <Button type="submit" disabled={!canUpload} className="gap-2">
          {upload.isLoading && <Spinner className="h-4 w-4" />}
          {localize('com_tspi_knowledge_upload')}
        </Button>
      </form>

      <h3 className="mb-2 mt-5 text-sm font-medium text-text-primary">
        {localize('com_tspi_knowledge_mine')}
      </h3>
      {mine.isLoading && <Spinner className="h-4 w-4" />}
      {mine.isError && (
        <p className="text-sm text-text-destructive">{localize(tspiUploadErrorKey(mine.error))}</p>
      )}
      {mine.data && <MyUploads items={mine.data.items} />}
    </div>
  );
}
