import { useState } from 'react';
import { FileText } from 'lucide-react';
import { Alert, Button, Skeleton, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { TReviewVersion } from 'librechat-data-provider';
import type { RefObject } from 'react';
import {
  useReviewVersionQuery,
  useReviewVersionFileQuery,
} from '~/data-provider/Marketplace/review';
import { FindingsList } from '../Publish/Steps';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const FIELDS = {
  description: 'com_marketplace_field_description',
  prompt: 'com_marketplace_field_prompt',
  body: 'com_marketplace_field_body',
  instructions: 'com_marketplace_field_instructions',
  tools: 'com_marketplace_field_tools',
  provider: 'com_marketplace_field_provider',
  model: 'com_marketplace_field_model',
  url: 'com_marketplace_field_url',
  type: 'com_marketplace_field_transport',
  oauth: 'com_marketplace_field_oauth',
  apiKey: 'com_marketplace_field_api_key',
} as const;

/** Which payload fields each kind shows first, in reading order. */
const ORDER: Record<TReviewVersion['listing']['kind'], Array<keyof typeof FIELDS>> = {
  prompt: ['prompt'],
  skill: ['description', 'body'],
  mcpServer: ['url', 'type', 'description', 'oauth', 'apiKey'],
  agent: ['description', 'instructions', 'tools', 'provider', 'model'],
};
const HIDDEN = new Set(['name', 'title']);

const BLOCK =
  'border-border-light bg-surface-secondary text-text-primary max-h-72 overflow-auto rounded-xl border p-3 text-xs break-words whitespace-pre-wrap';

function Value({ value }: { value: unknown }) {
  if (typeof value === 'string') {
    return <pre className={BLOCK}>{value}</pre>;
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
    return (
      <ul className={`${BLOCK} flex flex-col gap-1 font-mono`}>
        {(value as string[]).map((entry) => (
          <li key={entry}>{entry}</li>
        ))}
      </ul>
    );
  }
  return <pre className={BLOCK}>{JSON.stringify(value, null, 2)}</pre>;
}

export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-text-primary text-sm font-medium">{title}</h3>
      {children}
    </section>
  );
}

function File({ versionId, path }: { versionId: string; path: string }) {
  const localize = useLocalize();
  const file = useReviewVersionFileQuery(versionId, path);
  if (file.isLoading) {
    return <Skeleton className="h-24 w-full rounded-xl" aria-busy="true" />;
  }
  if (file.isError || !file.data) {
    return (
      <Alert variant="error">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span>{localize('com_marketplace_content_file_error')}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => file.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      </Alert>
    );
  }
  return <pre className={BLOCK}>{file.data.content}</pre>;
}

function Files({ versionId, files }: { versionId: string; files: TReviewVersion['files'] }) {
  const localize = useLocalize();
  const [path, setPath] = useState<string>();
  const size = new Intl.NumberFormat(undefined, {
    style: 'unit',
    unit: 'byte',
    unitDisplay: 'narrow',
    notation: 'compact',
  });
  return (
    <Section title={localize('com_marketplace_content_files')}>
      <ul className="flex flex-col gap-1">
        {files.map((file) => (
          <li key={file.path}>
            <Button
              type="button"
              variant={file.path === path ? 'secondary' : 'ghost'}
              size="sm"
              className="w-full justify-between"
              aria-pressed={file.path === path}
              onClick={() => setPath(file.path === path ? undefined : file.path)}
            >
              <span className="flex min-w-0 items-center gap-2">
                <FileText className="size-4 shrink-0" aria-hidden="true" />
                <span className="truncate font-mono">{file.path}</span>
              </span>
              <span className="text-text-secondary shrink-0 text-xs">{size.format(file.size)}</span>
            </Button>
          </li>
        ))}
      </ul>
      {path != null && <File key={path} versionId={versionId} path={path} />}
    </Section>
  );
}

/** A version's payload as full text: each kind's main fields first, the rest as JSON. */
export function Payload({
  kind,
  payload,
  tools,
}: {
  kind: TReviewVersion['listing']['kind'];
  payload: Record<string, unknown>;
  /** The tool names an approval covers, when the version has any. */
  tools?: string[];
}) {
  const localize = useLocalize();
  const shown = ORDER[kind].filter((key) => payload[key] != null && payload[key] !== '');
  const rest = Object.fromEntries(
    Object.entries(payload).filter(
      ([key, value]) => value != null && !HIDDEN.has(key) && !(shown as string[]).includes(key),
    ),
  );
  return (
    <>
      {shown.map((key) => (
        <Section key={key} title={localize(FIELDS[key])}>
          <Value value={payload[key]} />
        </Section>
      ))}
      {tools != null && tools.length > 0 && (
        <Section title={localize('com_marketplace_approved_tools')}>
          <Value value={tools} />
        </Section>
      )}
      {Object.keys(rest).length > 0 && (
        <Section title={localize('com_marketplace_content_other')}>
          <Value value={rest} />
        </Section>
      )}
    </>
  );
}

/** One version's content: what changed, scan warnings, the payload and its bundled files. The
 *  standalone view scrolls inside its dialog; the review panel scrolls it with the rest. */
export function ContentBody({
  versionId,
  contained = true,
}: {
  versionId: string;
  contained?: boolean;
}) {
  const localize = useLocalize();
  const query = useReviewVersionQuery(versionId, true);
  if (query.isLoading) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </div>
    );
  }
  if (query.isError || !query.data) {
    return (
      <Alert variant="error">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span>{localize('com_marketplace_content_error')}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      </Alert>
    );
  }
  const { payload, listing, changelog, scanWarnings, files } = query.data;
  return (
    <div className={cn('flex flex-col gap-4', contained && 'max-h-[60vh] overflow-y-auto pe-1')}>
      {changelog && (
        <Section title={localize('com_marketplace_changelog')}>
          <p className="text-text-secondary text-sm break-words">{changelog}</p>
        </Section>
      )}
      {scanWarnings.length > 0 && (
        <Alert variant="warning">
          <div>
            <p className="font-medium">{localize('com_marketplace_scan_warnings')}</p>
            <FindingsList findings={scanWarnings} />
          </div>
        </Alert>
      )}
      <Payload kind={listing.kind} payload={payload} />
      {files.length > 0 && <Files versionId={versionId} files={files} />}
    </div>
  );
}

/** A read-only view of one version's whole content, so a reviewer reads what they approve. */
export default function Content({
  versionId,
  name,
  open,
  onOpenChange,
  triggerRef,
}: {
  versionId: string;
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize('com_marketplace_content_title', { 0: name })}
        className="max-w-2xl"
        showCloseButton
        main={<ContentBody versionId={versionId} />}
      />
    </OGDialog>
  );
}
