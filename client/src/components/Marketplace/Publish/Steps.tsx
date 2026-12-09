import { useId } from 'react';
import { Lock, Users, Building2 } from 'lucide-react';
import {
  Alert,
  Input,
  Label,
  Skeleton,
  Checkbox,
  Textarea,
  ChoiceCards,
  InfoHoverCard,
} from '@librechat/client';
import type { ListingCapability, TPublishPreview } from 'librechat-data-provider';
import type { ChoiceCardOption } from '@librechat/client';
import type { ReactNode } from 'react';
import type { Finding, Visibility } from './model';
import Capabilities from '../Capabilities';
import { Collapse } from '~/components/ui';
import { formatFileSize } from '~/utils';
import { useLocalize } from '~/hooks';

export interface CardDraft {
  name: string;
  summary: string;
  category: string;
  tags: string;
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

export function DetailsStep({
  draft,
  onChange,
  tagsInvalid,
}: {
  draft: CardDraft;
  onChange: (next: CardDraft) => void;
  tagsInvalid: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  return (
    <div className="flex flex-col gap-4">
      <Field id={`${id}-name`} label={localize('com_ui_name')}>
        <Input
          id={`${id}-name`}
          value={draft.name}
          maxLength={128}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
        />
      </Field>
      <Field id={`${id}-summary`} label={localize('com_marketplace_summary')}>
        <Textarea
          id={`${id}-summary`}
          value={draft.summary}
          maxLength={512}
          className="min-h-16"
          onChange={(e) => onChange({ ...draft, summary: e.target.value })}
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id={`${id}-category`} label={localize('com_ui_category')}>
          <Input
            id={`${id}-category`}
            value={draft.category}
            maxLength={64}
            onChange={(e) => onChange({ ...draft, category: e.target.value })}
          />
        </Field>
        <Field id={`${id}-tags`} label={localize('com_marketplace_tags')}>
          <Input
            id={`${id}-tags`}
            value={draft.tags}
            aria-invalid={tagsInvalid}
            aria-describedby={`${id}-tags-hint`}
            placeholder={localize('com_marketplace_tags_placeholder')}
            onChange={(e) => onChange({ ...draft, tags: e.target.value })}
          />
          <span
            id={`${id}-tags-hint`}
            className={
              tagsInvalid ? 'text-text-destructive text-xs' : 'text-text-secondary text-xs'
            }
          >
            {localize('com_marketplace_tags_hint')}
          </span>
        </Field>
      </div>
    </div>
  );
}

export function FindingsList({ findings }: { findings: Finding[] }) {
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

export function ReviewStep({
  draft,
  tags,
  preview,
  loading,
  failure,
  versionMode,
  changelog,
  onChangelog,
  acknowledged,
  onAcknowledge,
}: {
  draft: CardDraft;
  tags: string[];
  /** The dry run's answer; absent while it loads or after it failed. */
  preview?: TPublishPreview;
  loading: boolean;
  failure?: ReactNode;
  /** The source is already listed, so this adds a version to it. */
  versionMode: boolean;
  changelog: string;
  onChangelog: (value: string) => void;
  acknowledged: boolean;
  onAcknowledge: (value: boolean) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const warnings = preview?.warnings ?? [];
  /** The server's card is what gets stored, so it wins over the draft once the dry run answers. */
  const card = preview?.card ?? { ...draft, tags };
  return (
    <div className="flex flex-col gap-4">
      <section
        aria-label={localize('com_marketplace_card_preview')}
        className="border-border-light bg-surface-secondary flex flex-col gap-1 rounded-xl border p-4"
      >
        <p className="text-text-primary text-sm font-semibold break-words">{card.name}</p>
        {card.summary && <p className="text-text-secondary text-sm break-words">{card.summary}</p>}
        <div className="text-text-secondary mt-1 flex flex-wrap gap-1.5 text-xs">
          {card.category && <span>{card.category}</span>}
          {card.tags.map((tag) => (
            <span key={tag} className="bg-surface-tertiary rounded-full px-2 py-0.5">
              {tag}
            </span>
          ))}
        </div>
      </section>
      {versionMode && <Alert variant="info">{localize('com_marketplace_already_listed')}</Alert>}
      {versionMode && (
        <Field id={`${id}-changelog`} label={localize('com_marketplace_changelog')}>
          <Textarea
            id={`${id}-changelog`}
            value={changelog}
            maxLength={4000}
            className="min-h-16"
            onChange={(e) => onChangelog(e.target.value)}
          />
        </Field>
      )}
      {failure}
      {loading && (
        <div className="flex flex-col gap-2" aria-busy="true">
          <span className="sr-only" role="status">
            {localize('com_ui_loading')}
          </span>
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-8 w-2/3 rounded-xl" />
        </div>
      )}
      {preview && (
        <>
          <CapabilityList capabilities={preview.capabilities} />
          <section aria-label={localize('com_marketplace_payload_preview')}>
            <div className="mb-1 flex items-center gap-2">
              <p className="text-text-primary text-sm font-medium">
                {localize('com_marketplace_payload_preview')}
              </p>
              <InfoHoverCard text={localize('com_marketplace_review_hint')} />
            </div>
            <pre className="border-border-light bg-surface-secondary text-text-secondary max-h-48 overflow-auto rounded-xl border p-3 text-xs break-words whitespace-pre-wrap">
              {JSON.stringify(preview.payload, null, 2)}
            </pre>
          </section>
          {preview.files.length > 0 && (
            <section
              aria-label={localize('com_marketplace_files_preview', {
                0: String(preview.files.length),
              })}
            >
              <p className="text-text-primary mb-1 text-sm font-medium">
                {localize('com_marketplace_files_preview', { 0: String(preview.files.length) })}
              </p>
              <ul className="border-border-light bg-surface-secondary text-text-secondary max-h-32 overflow-auto rounded-xl border p-3 text-xs">
                {preview.files.map((file) => (
                  <li key={file.path} className="flex justify-between gap-3">
                    <span className="min-w-0 break-all">{file.path}</span>
                    <span className="shrink-0 tabular-nums">{formatFileSize(file.size)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      <Collapse open={warnings.length > 0}>
        <div className="flex flex-col gap-3">
          <Alert variant="warning" role="alert">
            <div>
              <p className="font-medium">{localize('com_marketplace_warnings_title')}</p>
              <p>{localize('com_marketplace_warnings_body')}</p>
              <FindingsList findings={warnings} />
            </div>
          </Alert>
          <div className="flex items-start gap-2">
            <Checkbox
              id={`${id}-ack`}
              checked={acknowledged}
              onCheckedChange={(value) => onAcknowledge(value === true)}
              aria-labelledby={`${id}-ack-label`}
            />
            <Label id={`${id}-ack-label`} htmlFor={`${id}-ack`} variant="option">
              {localize('com_marketplace_warnings_ack')}
            </Label>
          </div>
        </div>
      </Collapse>
    </div>
  );
}

export function VisibilityStep({
  value,
  onChange,
  canShareEveryone,
  canShare,
}: {
  value: Visibility;
  onChange: (value: Visibility) => void;
  canShareEveryone: boolean;
  canShare: boolean;
}) {
  const localize = useLocalize();
  const labelId = useId();
  const options: ChoiceCardOption[] = [
    {
      value: 'private',
      label: localize('com_marketplace_visibility_private'),
      description: localize('com_marketplace_visibility_private_desc'),
      icon: <Lock className="size-4" aria-hidden="true" />,
    },
  ];
  if (canShare) {
    options.push({
      value: 'shared',
      label: localize('com_marketplace_visibility_shared'),
      description: localize('com_marketplace_visibility_shared_desc'),
      icon: <Users className="size-4" aria-hidden="true" />,
    });
  }
  if (canShareEveryone) {
    options.push({
      value: 'tenant',
      label: localize('com_marketplace_visibility_tenant'),
      description: localize('com_marketplace_visibility_tenant_desc'),
      icon: <Building2 className="size-4" aria-hidden="true" />,
    });
  }
  return (
    <div className="flex flex-col gap-3">
      <p id={labelId} className="text-text-secondary text-sm">
        {localize('com_marketplace_visibility_label')}
      </p>
      <ChoiceCards
        aria-labelledby={labelId}
        options={options}
        value={value}
        onChange={(next) => onChange(next as Visibility)}
        className="grid-flow-row sm:grid-flow-col"
      />
    </div>
  );
}

export function CapabilityList({ capabilities }: { capabilities: ListingCapability[] }) {
  const localize = useLocalize();
  return (
    <section aria-label={localize('com_marketplace_capabilities')}>
      <h3 className="text-text-primary mb-1 text-sm font-medium">
        {localize('com_marketplace_capabilities')}
      </h3>
      <Capabilities capabilities={capabilities} />
    </section>
  );
}
