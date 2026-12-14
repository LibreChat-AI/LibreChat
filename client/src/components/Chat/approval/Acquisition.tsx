import { memo } from 'react';
import type { Agents } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { useLocalize } from '~/hooks';

type Fields = Record<string, unknown>;

const PROVIDERS: Record<string, string> = {
  byteful: 'Byteful',
  oxylabs: 'Oxylabs',
  decodo: 'Decodo',
};

function record(value: unknown): Fields | undefined {
  if (typeof value === 'string') {
    try {
      return record(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function number(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function words(value: string): string {
  return value.replaceAll('_', ' ');
}

function place(value: string): string {
  return words(value).replace(/(?:^|\s)\p{L}/gu, (letter) => letter.toUpperCase());
}

function country(value: string): string {
  return value.length === 2 ? value.toUpperCase() : words(value);
}

/** A readable acquisition summary. Unknown or incomplete requests retain the raw preview. */
export default memo(function AcquisitionPreview({
  request,
  raw,
}: {
  request: Agents.ToolApprovalRequest;
  raw: string;
}): ReactElement | null {
  const localize = useLocalize();
  const args = record(request.arguments);
  const selection = record(args?.selection);
  const personaId = text(args?.personaId);
  const provider = text(args?.resourceProvider);
  const idempotencyKey = text(args?.idempotencyKey);
  if (!selection || !personaId || !idempotencyKey || PROVIDERS[provider] == null) {
    return (
      <pre
        dir="ltr"
        className="text-text-primary max-h-52 overflow-auto px-3 pt-0.5 pb-2.5 font-mono text-xs leading-5 break-words whitespace-pre-wrap"
      >
        {raw || localize('com_ui_no_arguments')}
      </pre>
    );
  }

  const target = record(selection.target);
  const kind = text(selection.kind);
  const city = text(target?.city) || text(selection.city);
  const region = text(target?.subdivision) || text(selection.region);
  const countryCode = text(selection.country);
  const location = [
    ...new Set(
      [city && place(city), region && place(region), country(countryCode)].filter(Boolean),
    ),
  ].join(', ');
  const rows = [
    { id: 'persona', label: localize('com_ui_persona_id'), value: personaId },
    { id: 'provider', label: localize('com_ui_provider'), value: PROVIDERS[provider] },
    ...(kind
      ? [
          {
            id: 'kind',
            label: localize('com_ui_product'),
            value: kind === 'isp' ? 'ISP' : words(kind),
          },
        ]
      : []),
    ...(location ? [{ id: 'location', label: localize('com_ui_location'), value: location }] : []),
    ...(text(target?.zip)
      ? [{ id: 'zip', label: localize('com_ui_zip_code'), value: text(target?.zip) }]
      : []),
    ...(number(target?.asn)
      ? [{ id: 'asn', label: localize('com_ui_asn'), value: number(target?.asn) }]
      : []),
    ...(text(selection.protocol)
      ? [
          {
            id: 'protocol',
            label: localize('com_ui_protocol'),
            value: text(selection.protocol).toUpperCase(),
          },
        ]
      : []),
    ...(number(selection.lifetime_seconds)
      ? [
          {
            id: 'lifetime',
            label: localize('com_ui_lifetime_seconds'),
            value: number(selection.lifetime_seconds),
          },
        ]
      : []),
    ...(number(selection.bandwidth_limit_gb)
      ? [
          {
            id: 'bandwidth',
            label: localize('com_ui_bandwidth_limit_gb'),
            value: number(selection.bandwidth_limit_gb),
          },
        ]
      : []),
    { id: 'key', label: localize('com_ui_idempotency_key'), value: idempotencyKey },
  ];

  return (
    <div className="px-3 pb-2.5">
      <h4 className="text-text-primary text-sm font-medium">{localize('com_ui_acquire_proxy')}</h4>
      <p className="text-text-secondary mt-0.5 text-xs">
        {localize('com_ui_acquisition_not_started')}
      </p>
      <dl className="mt-3 grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
        {rows.map((row) => (
          <div key={row.id} className="contents">
            <dt className="text-text-secondary">{row.label}</dt>
            <dd className="text-text-primary min-w-0 wrap-anywhere">
              <bdi>{row.value}</bdi>
            </dd>
          </div>
        ))}
      </dl>
      <details className="border-border-light mt-3 border-t pt-2">
        <summary className="text-text-secondary cursor-pointer text-xs font-medium">
          {localize('com_ui_view_raw_arguments')}
        </summary>
        <pre
          dir="ltr"
          className="text-text-primary mt-2 max-h-52 overflow-auto font-mono text-xs leading-5 break-words whitespace-pre-wrap"
        >
          {raw || localize('com_ui_no_arguments')}
        </pre>
      </details>
    </div>
  );
});
