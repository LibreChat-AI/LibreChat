import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { parseDraft } from '@librechat/chat/react';
import { Button, Spinner, TooltipAnchor } from '@librechat/client';
import { PermissionBits, ResourceType, dataService } from 'librechat-data-provider';
import { CodeXml, ExternalLink, Eye, Highlighter, MessageSquarePlus } from 'lucide-react';
import type {
  TArtifact,
  TArtifactKind,
  TArtifactAddress,
  TArtifactVersion,
  TArtifactVersionRef,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ArtifactAddress } from './Viewer';
import type { Ended } from './edit/useEdit';
import type { Draft } from './edit/store';
import {
  artifactError,
  isArtifactGone,
  useArtifactQuery,
  useNewestArtifactQuery,
  useArtifactAddressQuery,
  useRefreshSharedArtifact,
} from '~/data-provider/Exhibits';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import { RecordSharingContext } from '~/components/Sharing/container';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import useLocalize from '~/hooks/useLocalize';
import useMembers from './embed/useMembers';
import useLinked from './public/useLinked';
import { createDesk } from './live/desk';
import useFindings from './useFindings';
import Options from './library/Options';
import { changingAtom } from './state';
import { hasLostFocus } from './focus';
import { artifactUrl } from './links';
import Leaving from './edit/Leaving';
import useEdit from './edit/useEdit';
import Alone from './public/Alone';
import Versions from './Versions';
import Outdated from './Outdated';
import Problems from './Problems';
import CopyLink from './CopyLink';
import MakeCopy from './MakeCopy';
import Sharing from './Sharing';
import Drawing from './Drawing';
import Viewer from './Viewer';
import Code from './Code';

const Records = lazyWithRecovery(() => import('./records/Access'));
const Live = lazyWithRecovery(() => import('./live/Live'));
const Markup = lazyWithRecovery(() => import('./markup/Markup'));

function addressOf(data: TArtifactAddress | undefined, error: unknown): ArtifactAddress {
  if (error) {
    if (artifactError(error)?.code === 'version_not_found') {
      return { status: 'pruned' };
    }
    return { status: isArtifactGone(error) ? 'gone' : 'error' };
  }
  return data
    ? { status: 'ready', url: data.url, expiresAt: Date.parse(data.expiresAt) }
    : { status: 'loading' };
}

/** Why this person can save no longer, once the server has said so. */
function endedOf(known: TArtifact | null | undefined): Ended | undefined {
  if (known === null) {
    return 'gone';
  }
  return known && (known.permissions & PermissionBits.EDIT) === 0 ? 'view' : undefined;
}

type Edited = Pick<TArtifactVersion, 'number' | 'entry' | 'files'>;

/**
 * The version the editor is drawn from. The files the person changed are listed whether it has
 * them or not, and also while it cannot be asked for at all.
 */
function editedOf(
  version: Edited | undefined,
  draft: Draft | undefined,
  changed: string[],
): Edited | undefined {
  if (!draft || changed.length === 0) {
    return version;
  }
  const base = version ?? { number: draft.from, entry: changed[0], files: [] };
  const missing = changed.filter((path) => !base.files.some((file) => file.path === path));
  const added = missing.map((path) => ({ path, size: 0, sha256: '' }));
  return { ...base, files: [...base.files, ...added] };
}

interface Marked {
  /** What is asked for to show it. Another address for the same would load the page again. */
  shown: TArtifactVersionRef;
  number: number;
}

export interface PanelProps {
  artifactId: string;
  version: TArtifactVersionRef;
  /** Shown until the artifact has answered. */
  title: string;
  kind?: TArtifactKind;
  /** `held`: the version is an older one, where the person wants to stay. */
  onShow: (version: number, held: boolean) => void;
  /** See `Shell`. */
  onClose?: () => void;
  /** Puts a request to the agent into the composer. The person reads it and sends it, or not. */
  onAsk?: (request: string) => void;
  /** Begins a request for any change. Given where there is no composer beside the artifact. */
  onRequest?: (title: string) => void;
  /** See `Viewer`. */
  quiet?: boolean;
  /** See `Exhibit`. */
  drawn?: string;
  /** See `Shell`. */
  lead?: ReactNode;
  /** See `Viewer`. */
  absent?: ReactNode;
  /** Largest file in bytes the server takes, so that the editor can say so before sending. */
  fileLimit?: number;
  /** People may draw on artifacts here, to show an agent what they mean. */
  canMark?: boolean;
  /** Notes can be kept on artifacts here, for everybody who sees them. */
  canNote?: boolean;
}

/** A standalone artifact with its versions, as far as the person may see and change them. */
export default function Panel({
  artifactId,
  version: chosen,
  title,
  kind,
  onShow: display,
  onClose: hide,
  onAsk,
  onRequest,
  quiet,
  drawn,
  lead,
  absent,
  fileLimit,
  canMark = false,
  canNote = false,
}: PanelProps) {
  const localize = useLocalize();
  const [isCode, setCode] = useState(false);
  const [path, setPath] = useState<string | null>(null);
  /** The version that the person draws on. */
  const [marked, setMarked] = useState<Marked | null>(null);
  const isChanging = useAtomValue(changingAtom).has(artifactId);
  const guard = useAskBeforeLeaving();
  /** Showing another version, or closing, asks first while there are unsaved edits. */
  /** As a restore does: the address of the newest version is not asked again by itself. */
  const edit = useEdit(artifactId, fileLimit, (saved) => display(saved, false));
  const { drop } = edit;
  /**
   * Edits without a change are dropped as well: they would keep their version on screen. Unsaved
   * ones were saved or dropped by the question first.
   */
  const onShow = useCallback(
    (next: number, held: boolean, selectNote?: () => void) =>
      guard(() => {
        drop();
        selectNote?.();
        setMarked(selectNote ? { shown: next, number: next } : null);
        display(next, held);
      }),
    [guard, display, drop],
  );
  const onClose =
    hide &&
    (() =>
      guard(() => {
        drop();
        hide();
      }));
  const isMarking = marked !== null && canMark;
  const marker = useRef<HTMLButtonElement>(null);
  const wasMarking = useRef(false);
  /** Closing the notes takes the focus away with them. It goes to the button that opened them. */
  useEffect(() => {
    if (wasMarking.current && !isMarking && hasLostFocus()) {
      marker.current?.focus({ preventScroll: true });
    }
    wasMarking.current = isMarking;
  }, [isMarking]);
  /**
   * The version being edited stays on screen, even when another one is published meanwhile. So does
   * the one that is drawn on.
   */
  const version = edit.draft?.from ?? (isMarking ? marked.shown : chosen);
  const { data, error, refetch } = useArtifactAddressQuery(artifactId, version);
  /** Edits that are not saved stay on screen, whatever becomes of the artifact meanwhile. */
  const isUnsaved = edit.changed.length > 0;
  /** A refused address does not say what became of the access, which saving depends on. */
  const isRefused = error != null && isArtifactGone(error);
  /** Also keeps the title and the versions in place while another version loads. */
  const { data: known } = useArtifactQuery(artifactId);
  const refresh = useRefreshSharedArtifact(artifactId);
  const isPruned = artifactError(error)?.code === 'version_not_found';
  const { error: newestError, refetch: findNewest } = useNewestArtifactQuery(artifactId, version);
  const hasEnded = data !== undefined && known === null;
  const address: ArtifactAddress = hasEnded
    ? { status: 'gone' }
    : addressOf(data, (isPruned && newestError) || error);

  const load = useCallback(async () => {
    if (!isPruned) {
      return (await refetch()).data?.url;
    }
    const found = await findNewest();
    if (found.isSuccess) {
      onShow(found.data.artifact.currentVersion, false);
    }
  }, [isPruned, findNewest, onShow, refetch]);

  const { findings, take } = useFindings(artifactId, data?.version);
  /** Only for a page that reads live data the rest is loaded. */
  const {
    members,
    take: answer,
    serve,
  } = useMembers({
    artifactId,
    live: data?.artifact?.records ? undefined : data?.version.live,
    title: known?.title ?? title,
    version: data?.version.number,
  });
  const slots = useMemo(() => ({ open: dataService.openArtifactEmbed, serve }), [serve]);
  const [round, setRound] = useState(0);
  const reload = useCallback(() => setRound((count) => count + 1), []);
  const codeLabel = localize(isCode ? 'com_ui_preview' : 'com_ui_show_code');
  const CodeIcon = isCode ? Eye : CodeXml;
  const can = (bit: PermissionBits): boolean => ((known?.permissions ?? 0) & bit) !== 0;
  const isLinked = useLinked(artifactId, known);
  const canKeep = canNote && can(PermissionBits.COMMENT | PermissionBits.EDIT);
  const isNoted = canNote && known?.isNoted === true;
  const markLabel = localize(isNoted ? 'com_ui_exhibit_notes' : 'com_ui_exhibit_mark');
  const lost = endedOf(known) ?? (isRefused ? 'gone' : undefined);
  const ended = isUnsaved ? lost : undefined;
  /** An edit with nothing changed would stay behind, and open by itself once the right is back. */
  const isSpent = lost !== undefined && !isUnsaved && edit.draft !== undefined;
  useEffect(() => {
    if (isSpent) {
      drop();
    }
  }, [isSpent, drop]);
  const edited = editedOf(data?.version, edit.draft, edit.changed);
  const { clear } = edit;
  useEffect(() => {
    if (!ended) {
      return;
    }
    setCode(true);
    /** What a save met while the right was gone says nothing once it is back. */
    return clear;
  }, [ended, clear]);
  /**
   * A refused address is not asked for again by itself. A refusal also says that there is no
   * artifact to see, so one that is known since then has to be asked about.
   */
  const isOutdated = isUnsaved && isRefused && known != null;
  useEffect(() => {
    if (isOutdated) {
      void refetch();
    }
  }, [isOutdated, refetch]);
  const draft = useMemo(() => (drawn ? parseDraft(drawn) : null), [drawn]);
  /** Not known of the newest version until it has answered. */
  const shown =
    data?.version.number ?? (typeof version === 'number' ? version : known?.currentVersion);
  const newest = known?.currentVersion ?? shown;
  /** Never release current records to a historical version, a non-strict frame, or an embedded page. */
  const hasRecords =
    data?.artifact?.records &&
    data.artifact.isLive &&
    data.version.live &&
    !data.version.embeds &&
    Object.keys(data.version.live.calls).length === 0 &&
    data.version.number === newest &&
    data.artifact.currentVersion === newest &&
    !data.artifact.archivedAt &&
    !known?.archivedAt;
  const recordPage = hasRecords ? `${artifactId}:${shown}` : undefined;
  const records = useMemo(() => (recordPage ? createDesk() : undefined), [recordPage]);
  /** What was the newest version is no longer, but it is still the one that is drawn on. */
  const isOvertaken = marked !== null && shown !== undefined && shown !== marked.number;
  useEffect(() => {
    if (isOvertaken) {
      setMarked((current) => current && { ...current, shown: current.number });
    }
  }, [isOvertaken]);
  /** The list of versions may have been loaded since, and know of a newer one. */
  const show = (next: number, listed = next, selectNote?: () => void) =>
    onShow(next, next < Math.max(newest ?? next, listed), selectNote);
  /**
   * Only names the artifact. What the page says about its errors stays out of the person's own
   * words: the agent reads it with its tool, where it is marked as coming from the page.
   */
  const ask =
    onAsk && shown !== undefined && shown === newest && can(PermissionBits.EDIT)
      ? () =>
          onAsk(
            localize('com_ui_exhibit_fix_request', {
              0: known?.title ?? title,
              1: String(shown),
            }),
          )
      : undefined;
  /** A link to the newest version stays with the newest one. */
  const url = artifactUrl(artifactId, shown === newest ? undefined : shown);
  return (
    <>
      <Leaving edit={edit} ended={ended} onFailed={() => setCode(true)} />
      <Viewer
        key={recordPage}
        kind={known?.kind ?? kind}
        title={known?.title ?? title}
        version={version}
        address={address}
        artifactId={artifactId}
        onClose={onClose}
        quiet={quiet}
        lead={lead}
        absent={absent}
        onRenew={load}
        onFindings={take}
        onCall={records?.take ?? answer}
        slots={slots}
        round={round}
        layer={
          isMarking && shown === marked.number
            ? (link, isAway) => (
                <Suspense fallback={null}>
                  <Markup
                    link={link}
                    isAway={isAway}
                    version={marked.number}
                    artifactId={artifactId}
                    title={known?.title ?? title}
                    canEdit={can(PermissionBits.EDIT)}
                    canKeep={canKeep}
                    isNoted={isNoted}
                    hidesNames={known?.hidesNames}
                    onAsk={onAsk}
                    onVersion={(next, select) => show(next, next, select)}
                    onClose={() => setMarked(null)}
                  />
                </Suspense>
              )
            : undefined
        }
        footer={
          address.status === 'ready' && (
            <>
              {findings && <Problems findings={findings} onFix={ask} />}
              {records && data && (
                <Suspense fallback={null}>
                  <Records
                    artifactId={artifactId}
                    version={data.version.number}
                    origin={new URL(data.url).origin}
                    desk={records}
                    isHidden={isCode}
                    onReload={reload}
                  />
                </Suspense>
              )}
              {data && members.length > 0 && (
                <Suspense fallback={null}>
                  <Live
                    key={`${artifactId}:${data.version.number}`}
                    members={members}
                    page={{ artifactId, version: data.version.number }}
                    isHidden={isCode}
                    title={known?.title ?? title}
                    origin={new URL(data.url).origin}
                    onReload={reload}
                  />
                </Suspense>
              )}
            </>
          )
        }
        cover={draft && <Drawing draft={draft} title={title} />}
        code={
          isCode &&
          edited &&
          (address.status === 'ready' || isUnsaved) && (
            <Code
              artifactId={artifactId}
              version={edited}
              path={path}
              onChoose={setPath}
              edit={can(PermissionBits.EDIT) || isUnsaved ? edit : undefined}
              ended={ended}
              newest={newest}
              isChanging={isChanging}
            />
          )
        }
        actions={
          known &&
          address.status !== 'gone' && (
            <>
              {isChanging && (
                <span
                  role="status"
                  className="text-text-secondary flex items-center gap-1.5 text-xs"
                >
                  <Spinner className="size-3.5" aria-hidden="true" />
                  <span className="@max-md/exhibit:sr-only">{localize('com_ui_updating')}</span>
                </span>
              )}
              {onRequest && can(PermissionBits.EDIT) && (
                <TooltipAnchor
                  side="bottom"
                  description={localize('com_ui_exhibit_change')}
                  render={
                    <Button
                      size="icon"
                      type="button"
                      variant="ghost"
                      onClick={() => onRequest(known.title)}
                      aria-label={localize('com_ui_exhibit_change')}
                      className="size-9"
                    >
                      <MessageSquarePlus className="size-4" aria-hidden="true" />
                    </Button>
                  }
                />
              )}
              {canMark &&
                (onAsk || canKeep || isNoted) &&
                !isMarking &&
                !isCode &&
                address.status === 'ready' && (
                  <TooltipAnchor
                    side="bottom"
                    description={markLabel}
                    render={
                      <Button
                        ref={marker}
                        size="icon"
                        type="button"
                        variant="ghost"
                        onClick={() =>
                          shown !== undefined && setMarked({ shown: version, number: shown })
                        }
                        aria-label={markLabel}
                        className="relative size-9"
                      >
                        <Highlighter className="size-4" aria-hidden="true" />
                        {isNoted && (
                          <span className="bg-status-info ring-presentation absolute end-1 top-1 size-2 rounded-full ring-2" />
                        )}
                      </Button>
                    }
                  />
                )}
              <TooltipAnchor
                side="bottom"
                description={codeLabel}
                render={
                  <Button
                    size="icon"
                    type="button"
                    variant="ghost"
                    onClick={() => setCode(!isCode)}
                    aria-label={codeLabel}
                    className="size-9"
                  >
                    <CodeIcon className="size-4" aria-hidden="true" />
                  </Button>
                }
              />
              {onClose && (
                <TooltipAnchor
                  side="bottom"
                  description={localize('com_ui_exhibit_open_page')}
                  render={
                    <Button
                      asChild
                      size="icon"
                      variant="ghost"
                      className="size-9 @max-md/exhibit:hidden"
                    >
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={localize('com_ui_exhibit_open_page')}
                      >
                        <ExternalLink className="size-4" aria-hidden="true" />
                      </a>
                    </Button>
                  }
                />
              )}
              <CopyLink url={url} />
              {onClose && (
                <MakeCopy
                  artifact={known}
                  version={shown ?? known.currentVersion}
                  /** With the other buttons of an editor there would be no room for the title. */
                  className={can(PermissionBits.EDIT) ? '@max-md/exhibit:hidden' : undefined}
                />
              )}
              {shown !== undefined && (
                <Versions artifactId={artifactId} version={shown} onShow={show} />
              )}
              {can(PermissionBits.SHARE) && (
                <RecordSharingContext.Provider value={known.records === true}>
                  <GenericGrantAccessDialog
                    compact
                    isLinked={isLinked}
                    /** Its icon and name still tell who has access where the word has no room. */
                    buttonClassName="@max-md/exhibit:[&>:last-child]:hidden"
                    resourceDbId={known._id}
                    resourceName={known.title}
                    resourceType={ResourceType.ARTIFACT}
                    onGrantAccess={refresh}
                    alone={<Alone artifactId={artifactId} />}
                    extra={
                      <Sharing
                        artifactId={artifactId}
                        kind={known.kind}
                        isLive={known.isLive}
                        hidesNames={known.hidesNames}
                        shown={shown ?? known.currentVersion}
                      />
                    }
                  />
                </RecordSharingContext.Provider>
              )}
              {!onClose && <Options artifact={known} shown={shown} />}
            </>
          )
        }
        notice={
          address.status === 'ready' &&
          shown !== undefined &&
          newest !== undefined &&
          shown < newest && (
            <Outdated
              artifactId={artifactId}
              version={shown}
              newest={newest}
              canRestore={can(PermissionBits.EDIT)}
              onShow={show}
            />
          )
        }
      />
    </>
  );
}
