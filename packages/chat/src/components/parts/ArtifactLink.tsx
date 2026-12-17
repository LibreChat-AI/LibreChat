import { memo, useEffect, useMemo } from 'react';
import { cn, Button, useLocalize } from '@librechat/client';
import { AppWindow, FileText, TriangleAlert, Workflow } from 'lucide-react';
import type { StoredContentPart, TArtifactKind } from 'librechat-data-provider';
import type { ComponentType, NamedExoticComponent } from 'react';
import type { ArtifactWriting, PublishedArtifact } from '../../core/parts/exhibit';
import type { ExhibitPanel } from '../../react/host';
import {
  readBy,
  publishedBy,
  hasArtifactCall,
  writingArtifacts,
  openableArtifacts,
} from '../../core/parts/exhibit';
import { ARTIFACT_ROW_NAV_SPACING, ROW_GLYPH_SLOT, TOOL_ROW_CLASSES } from './rows';
import { useMessagePartsHost } from '../../react/host';

type Kind = {
  Icon: ComponentType<{ className?: string }>;
  label:
    | 'com_ui_artifact_format_html'
    | 'com_ui_artifact_format_react'
    | 'com_ui_artifact_format_diagram'
    | 'com_ui_artifact_format_document';
};

const KINDS: Readonly<Record<TArtifactKind, Kind>> = {
  html: { Icon: AppWindow, label: 'com_ui_artifact_format_html' },
  react: { Icon: AppWindow, label: 'com_ui_artifact_format_react' },
  diagram: { Icon: Workflow, label: 'com_ui_artifact_format_diagram' },
  document: { Icon: FileText, label: 'com_ui_artifact_format_document' },
};

const useNoPanel = (): ExhibitPanel | null => null;

type ArtifactLinkProps = PublishedArtifact & {
  /** Whether the reply it was published in is still being written. */
  isSubmitting: boolean;
};

/** The row that opens an artifact of the library. It stays in view when the calls fold away. */
export const ArtifactLink: NamedExoticComponent<ArtifactLinkProps> = memo(function ArtifactLink({
  artifactId,
  version,
  kind,
  title,
  problems,
  isPending,
  isRead,
  isSubmitting,
}: ArtifactLinkProps) {
  const localize = useLocalize();
  const { useExhibitPanel = useNoPanel } = useMessagePartsHost();
  const panel = useExhibitPanel();
  const offer = panel?.offer;
  /** Rows of earlier replies name earlier versions, and each opens its own. */
  const shown = panel?.current;
  const isShown = shown?.artifactId === artifactId && shown.version === version;
  const { Icon, label } = KINDS[kind];

  useEffect(() => {
    if (isSubmitting && !isRead) {
      offer?.({ artifactId, version, kind, title });
    }
  }, [artifactId, version, kind, title, isRead, isSubmitting, offer]);

  const content = (
    <>
      <span className={cn(ROW_GLYPH_SLOT, 'text-status-info')} aria-hidden="true">
        <Icon className="size-4 shrink-0" />
      </span>
      <span className="min-w-0 truncate font-medium" title={title}>
        {title}
      </span>
      {/* The icon says the same, so in a narrow chat the title gets the room. */}
      <span className="text-text-tertiary ring-border-light text-3xs shrink-0 rounded px-1.5 leading-5 font-medium tracking-wide uppercase ring-1 ring-inset @max-xs:sr-only">
        {localize(label)}
      </span>
      <span className="shrink-0 text-xs font-normal">
        {localize('com_ui_exhibit_version', { 0: String(version) })}
      </span>
      {isPending && isSubmitting && (
        <span className="text-text-tertiary min-w-0 truncate text-xs font-normal">
          {localize('com_ui_exhibit_checking')}
        </span>
      )}
      {problems !== undefined && (
        <span className="text-text-warning flex shrink-0 items-center gap-1 text-xs font-normal">
          <TriangleAlert className="size-3.5" aria-hidden="true" />
          {localize('com_ui_exhibit_problems', { count: problems })}
        </span>
      )}
    </>
  );
  /** Not a button, and taller than one: the note below says where the artifact can be opened. */
  if (!panel) {
    return (
      <div
        className={cn(
          'text-text-secondary mt-1.5 mb-3 flex flex-wrap items-center gap-x-2.5 text-sm',
          ARTIFACT_ROW_NAV_SPACING,
        )}
      >
        {content}
        <span className="basis-full ps-8.5 text-xs">{localize('com_ui_exhibit_elsewhere')}</span>
      </div>
    );
  }
  return (
    <div
      className={cn(
        TOOL_ROW_CLASSES,
        'group/artifact text-text-secondary mb-3 text-sm',
        ARTIFACT_ROW_NAV_SPACING,
      )}
    >
      <Button
        type="button"
        variant="disclosure"
        aria-expanded={isShown}
        onClick={() => (isShown ? panel.close() : panel.open({ artifactId, version, kind, title }))}
        className="min-w-0 flex-1"
      >
        <span
          className={cn(
            'group-hover/artifact:text-text-primary flex min-w-0 items-center gap-2.5',
            isShown && 'text-text-primary',
          )}
        >
          {content}
          <span className="sr-only">
            {localize(isShown ? 'com_ui_click_to_close' : 'com_ui_artifact_click')}
          </span>
        </span>
      </Button>
    </div>
  );
});

/** The row of a call that stands by itself, if it has published something. */
export function CallLink({
  callId,
  output,
  isSubmitting,
}: {
  callId?: string;
  output: string;
  isSubmitting: boolean;
}): React.JSX.Element | null {
  const { useExhibitPanel = useNoPanel } = useMessagePartsHost();
  const saved = useExhibitPanel()?.saved;
  const published = useMemo(
    () => publishedBy({ id: callId, output }, saved),
    [callId, output, saved],
  );
  return published ? <ArtifactLink {...published} isSubmitting={isSubmitting} /> : null;
}

/** The row of a call that has read an artifact and stands by itself. */
export function ReadLink({ output }: { output: string }): React.JSX.Element | null {
  const artifact = useMemo(() => readBy(output), [output]);
  return artifact ? <ArtifactLink {...artifact} isSubmitting={false} /> : null;
}

/** Keeps the panel informed of a call that is still writing. Draws nothing: the call's row does. */
export function ArtifactFollower({ callId, args, kind, artifactId }: ArtifactWriting): null {
  const { useExhibitPanel = useNoPanel } = useMessagePartsHost();
  const { follow, settle } = useExhibitPanel() ?? {};
  useEffect(() => {
    follow?.({ callId, args, kind, artifactId });
  }, [follow, callId, args, kind, artifactId]);
  useEffect(() => () => settle?.(callId), [settle, callId]);
  return null;
}

type ArtifactLinksProps = {
  parts: ReadonlyArray<StoredContentPart | undefined>;
  isSubmitting: boolean;
};

/**
 * A row for each artifact that a fold of calls published or read, drawn outside of the fold. Most
 * folds have none, and those do not follow the panel.
 */
export function ArtifactLinks(props: ArtifactLinksProps): React.JSX.Element | null {
  return hasArtifactCall(props.parts) ? <OpenableLinks {...props} /> : null;
}

function OpenableLinks({ parts, isSubmitting }: ArtifactLinksProps): React.JSX.Element[] {
  const { useExhibitPanel = useNoPanel } = useMessagePartsHost();
  const saved = useExhibitPanel()?.saved;
  const artifacts = useMemo(() => openableArtifacts(parts, saved), [parts, saved]);
  const links = artifacts.map((artifact) => (
    <ArtifactLink key={artifact.artifactId} {...artifact} isSubmitting={isSubmitting} />
  ));
  if (!isSubmitting) {
    return links;
  }
  const followers = writingArtifacts(parts).map((writing) => (
    <ArtifactFollower key={writing.callId} {...writing} />
  ));
  return [...links, ...followers];
}
