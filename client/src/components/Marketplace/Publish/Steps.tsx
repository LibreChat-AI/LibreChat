import { useId } from 'react';
import {
  Alert,
  Input,
  Label,
  Radio,
  Chip,
  Skeleton,
  FieldMessage,
  labelVariants,
  Checkbox,
  Textarea,
  InfoHoverCard,
} from '@librechat/client';
import type { ListingKind, ListingCapability, TPublishPreview } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Visibility } from './model';
import { Payload, FindingsList } from '../Review/Content';
import { useAuthContext, useLocalize } from '~/hooks';
import { insertUserName } from '~/utils/name';
import Capabilities from '../Capabilities';
import { Collapse } from '~/components/ui';
import { formatFileSize } from '~/utils';

export interface CardDraft {
  name: string;
  summary: string;
  category: string;
  tags: string;
}

function Field({
  id,
  label,
  info,
  required = false,
  children,
}: {
  id: string;
  label: string;
  /** Rules and meaning that do not need a line of their own, shown in a hover card. */
  info?: string;
  required?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <Label variant="field" htmlFor={id} className="w-fit">
          {label}
          {required && (
            <>
              {' '}
              <span className="text-text-destructive" aria-hidden="true">
                *
              </span>
            </>
          )}
        </Label>
        {info && <InfoHoverCard icon="info" text={info} />}
      </div>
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
      <Field
        id={`${id}-name`}
        label={localize('com_ui_name')}
        info={localize('com_marketplace_publish_info')}
        required
      >
        <Input
          id={`${id}-name`}
          value={draft.name}
          maxLength={128}
          aria-required="true"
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
        <Field
          id={`${id}-tags`}
          label={localize('com_marketplace_tags')}
          info={localize('com_marketplace_tags_hint')}
        >
          <Input
            id={`${id}-tags`}
            value={draft.tags}
            aria-invalid={tagsInvalid}
            aria-describedby={tagsInvalid ? `${id}-tags-error` : undefined}
            placeholder={localize('com_marketplace_tags_placeholder')}
            onChange={(e) => onChange({ ...draft, tags: e.target.value })}
          />
          {/* Holds its line, so an error appearing does not push the form down. */}
          <FieldMessage
            id={`${id}-tags-error`}
            message={tagsInvalid ? localize('com_marketplace_tags_invalid') : null}
          />
        </Field>
      </div>
    </div>
  );
}

/** A card's category and tags, as browse shows them; nothing when it has neither. */
export function CardMeta({ category, tags = [] }: { category?: string; tags?: string[] }) {
  if (!category && tags.length === 0) {
    return null;
  }
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      {category && <span className="text-text-secondary text-xs">{category}</span>}
      {tags.map((tag) => (
        <Chip key={tag} tone="surface">
          {tag}
        </Chip>
      ))}
    </div>
  );
}

export function ReviewStep({
  kind,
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
  kind: ListingKind;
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
  /** Read as browse shows it to this viewer; the field and the payload keep the placeholder. */
  const viewerName = useAuthContext().user?.name;
  const summary =
    kind === 'agent' && card.summary ? insertUserName(card.summary, viewerName) : card.summary;
  return (
    <div className="flex flex-col gap-4">
      {/* The card as browse will show it, read on the dialog itself rather than in a box. */}
      <section
        aria-label={localize('com_marketplace_card_preview')}
        className="flex flex-col gap-1"
      >
        <p className="text-text-primary text-sm font-semibold break-words">{card.name}</p>
        {summary && <p className="text-text-secondary text-sm break-words">{summary}</p>}
        <CardMeta category={card.category} tags={card.tags} />
      </section>
      {versionMode && (
        <Field
          id={`${id}-changelog`}
          label={localize('com_marketplace_changelog_optional')}
          info={localize('com_marketplace_already_listed')}
        >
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
      <div className="flex flex-col gap-4" aria-busy={loading}>
        {loading && (
          <>
            <span className="sr-only" role="status">
              {localize('com_ui_loading')}
            </span>
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-8 w-2/3" />
          </>
        )}
        {preview && (
          <>
            <CapabilityList capabilities={preview.capabilities} />
            <section
              aria-label={localize('com_marketplace_payload_preview')}
              className="flex flex-col gap-3"
            >
              <div className="flex items-center gap-1.5">
                <h3 className={labelVariants({ variant: 'section' })}>
                  {localize('com_marketplace_payload_preview')}
                </h3>
                <InfoHoverCard icon="info" text={localize('com_marketplace_review_hint')} />
              </div>
              <Payload kind={kind} payload={preview.payload} summary={card.summary} nested />
            </section>
            {preview.files.length > 0 && (
              <section
                aria-label={localize('com_marketplace_files_preview', {
                  0: String(preview.files.length),
                })}
              >
                <h3 className={labelVariants({ variant: 'section' })}>
                  {localize('com_marketplace_files_preview', { 0: String(preview.files.length) })}
                </h3>
                <ul className="text-text-secondary mt-1.5 flex flex-col gap-1 text-xs">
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
      </div>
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

const DESCRIPTIONS = {
  private: 'com_marketplace_visibility_private_desc',
  shared: 'com_marketplace_visibility_shared_desc',
  tenant: 'com_marketplace_visibility_tenant_desc',
} as const;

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
  const options = [{ value: 'private', label: localize('com_marketplace_visibility_private') }];
  if (canShare) {
    options.push({ value: 'shared', label: localize('com_marketplace_visibility_shared') });
  }
  if (canShareEveryone) {
    options.push({ value: 'tenant', label: localize('com_marketplace_visibility_tenant') });
  }
  const single = options.length === 1;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-1.5">
        <p id={labelId} className="text-text-primary text-sm font-medium">
          {localize('com_marketplace_visibility_label')}
        </p>
        <InfoHoverCard
          icon="info"
          label={localize('com_marketplace_visibility_label')}
          content={
            <div className="flex flex-col gap-2">
              <p>{localize(DESCRIPTIONS[single ? 'private' : value])}</p>
              <p>{localize('com_marketplace_audience_timing')}</p>
            </div>
          }
        />
      </div>
      {single ? (
        <p className="text-text-primary text-sm">{options[0].label}</p>
      ) : (
        <Radio
          aria-labelledby={labelId}
          options={options}
          value={value}
          onChange={(next) => onChange(next as Visibility)}
          wrap
        />
      )}
    </div>
  );
}

export function CapabilityList({ capabilities }: { capabilities: ListingCapability[] }) {
  const localize = useLocalize();
  return (
    <section aria-label={localize('com_marketplace_capabilities')}>
      <h3 className={`${labelVariants({ variant: 'section' })} mb-1.5`}>
        {localize('com_marketplace_capabilities')}
      </h3>
      <Capabilities capabilities={capabilities} />
    </section>
  );
}
