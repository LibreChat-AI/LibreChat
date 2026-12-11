import { useState } from 'react';
import { FileText, ChevronRight } from 'lucide-react';
import {
  Alert,
  Button,
  Skeleton,
  labelVariants,
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from '@librechat/client';
import type { TReviewVersion } from 'librechat-data-provider';
import {
  useReviewVersionQuery,
  useReviewVersionFileQuery,
} from '~/data-provider/Marketplace/review';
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

/** Authored text each kind leads with, in reading order; shown whole, whitespace kept. */
const TEXT: Record<TReviewVersion['listing']['kind'], Array<keyof typeof FIELDS>> = {
  prompt: ['prompt'],
  skill: ['description', 'body'],
  mcpServer: ['description'],
  agent: ['description', 'instructions'],
};
/** Short facts each kind has, read as label and value. */
const FACTS: Record<TReviewVersion['listing']['kind'], Array<keyof typeof FIELDS>> = {
  prompt: [],
  skill: [],
  mcpServer: ['url', 'type', 'oauth', 'apiKey'],
  agent: ['provider', 'model', 'tools'],
};
const HIDDEN = new Set(['name', 'title']);

/** Whether a value says anything: empty text and empty lists are left out of the main view. */
const present = (value: unknown) =>
  value != null && value !== '' && !(Array.isArray(value) && value.length === 0);

/** Raw fields in full, for whoever needs the exact shape. */
const RAW = 'text-text-secondary font-mono text-xs break-words whitespace-pre-wrap';

/** A short value as text: lists joined, flags as yes or no, settings objects as present. */
function Fact({ value }: { value: unknown }) {
  const localize = useLocalize();
  if (typeof value === 'boolean') {
    return <>{localize(value ? 'com_ui_yes' : 'com_ui_no')}</>;
  }
  if (Array.isArray(value)) {
    return <>{value.map((entry) => String(entry)).join(', ')}</>;
  }
  if (typeof value === 'object') {
    return <>{localize('com_ui_yes')}</>;
  }
  return <>{String(value)}</>;
}

/** A disclosure in the reading flow: rolls open in place, so one body owns the scrolling. Its
 *  content mounts only while open. */
export function Disclosure({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger appearance="disclosure" className="flex items-center">
        {/* The app's disclosure chevron: pointing at the label while closed, down once open. */}
        <ChevronRight
          className={cn(
            'text-text-secondary size-4 shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none',
            open && 'rotate-90',
          )}
          aria-hidden="true"
        />
        <span className="text-text-primary text-sm font-medium">{title}</span>
      </CollapsibleTrigger>
      <CollapsibleContent motion="height" className="overflow-hidden">
        <div className="pt-2">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Scan findings, one file and rule per line. */
export function FindingsList({ findings }: { findings: Array<{ path: string; rule: string }> }) {
  return (
    <ul className="mt-2 flex flex-col gap-1 text-xs">
      {findings.map((finding) => (
        <li key={`${finding.path}:${finding.rule}`} className="font-mono break-all">
          {finding.path} ({finding.rule})
        </li>
      ))}
    </ul>
  );
}

export function Section({
  title,
  nested = false,
  children,
}: {
  title: string;
  /** A part of a section that already has its own heading: a quieter label, so they do not
   *  read as two headings in a row. */
  nested?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3
        className={
          nested ? 'text-text-secondary text-xs font-medium' : labelVariants({ variant: 'section' })
        }
      >
        {title}
      </h3>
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
  return <pre className={RAW}>{file.data.content}</pre>;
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

/**
 * A version's payload as a reader sees it: the authored text whole, short facts as labels and
 * values, and every raw field under Technical details. A description equal to the summary shown
 * above it is not repeated.
 */
export function Payload({
  kind,
  payload,
  tools,
  summary,
  nested = false,
}: {
  kind: TReviewVersion['listing']['kind'];
  payload: Record<string, unknown>;
  /** The tool names an approval covers, when the version has any. */
  tools?: string[];
  /** The listing summary already on screen. */
  summary?: string;
  /** Inside a section of its own, so its parts take the quieter heading. */
  nested?: boolean;
}) {
  const localize = useLocalize();
  const text = TEXT[kind].filter(
    (key) =>
      present(payload[key]) &&
      !(key === 'description' && String(payload[key]).trim() === summary?.trim()),
  );
  const facts: Array<[string, unknown]> = FACTS[kind]
    .filter((key) => present(payload[key]))
    .map((key) => [localize(FIELDS[key]), payload[key]]);
  if (tools != null && tools.length > 0) {
    facts.push([localize('com_marketplace_approved_tools'), tools]);
  }
  const raw = Object.fromEntries(Object.entries(payload).filter(([key]) => !HIDDEN.has(key)));
  return (
    <>
      {text.map((key) => (
        <Section key={key} title={localize(FIELDS[key])} nested={nested}>
          <p className="text-text-primary text-sm break-words whitespace-pre-wrap">
            {String(payload[key])}
          </p>
        </Section>
      ))}
      {facts.length > 0 && (
        <dl className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
          {facts.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-text-secondary truncate">{label}</dt>
              <dd className="text-text-primary wrap-anywhere">
                <Fact value={value} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      {Object.keys(raw).length > 0 && (
        <Disclosure title={localize('com_marketplace_technical_details')}>
          <pre className={RAW}>{JSON.stringify(raw, null, 2)}</pre>
        </Disclosure>
      )}
    </>
  );
}

type VersionQuery = ReturnType<typeof useReviewVersionQuery>;

/** One version's content, scrolled with whatever holds it: scan warnings first, what changed,
 *  the payload and its files. Pass the
 *  version query when the caller also needs to know whether it loaded (the review panel enables
 *  Approve on it); otherwise this reads it itself. */
export function ContentBody({
  versionId,
  query: lifted,
  summary,
  warnings = true,
}: {
  versionId: string;
  query?: VersionQuery;
  /** Off when the caller shows the scan findings itself, higher up. */
  warnings?: boolean;
  summary?: string;
}) {
  const localize = useLocalize();
  const own = useReviewVersionQuery(versionId, lifted == null);
  const query = lifted ?? own;
  if (query.isLoading) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }
  if (query.isError || !query.data) {
    return (
      <Alert variant="error">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span>{localize('com_marketplace_content_error')}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={query.isFetching}
            onClick={() => query.refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      </Alert>
    );
  }
  const { payload, listing, changelog, scanWarnings, files } = query.data;
  return (
    <div className="flex flex-col gap-4">
      {warnings && scanWarnings.length > 0 && (
        <Alert variant="warning">
          <div>
            <p className="font-medium">{localize('com_marketplace_scan_warnings')}</p>
            <FindingsList findings={scanWarnings} />
          </div>
        </Alert>
      )}
      {changelog && (
        <Section title={localize('com_marketplace_changelog')}>
          <p className="text-text-primary text-sm break-words">{changelog}</p>
        </Section>
      )}
      <Payload kind={listing.kind} payload={payload} summary={summary} />
      {files.length > 0 && <Files versionId={versionId} files={files} />}
    </div>
  );
}
