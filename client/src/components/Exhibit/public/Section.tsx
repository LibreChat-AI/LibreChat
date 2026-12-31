import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import {
  Button,
  Dropdown,
  ErrorCard,
  Input,
  Radio,
  Spinner,
  useToastContext,
} from '@librechat/client';
import type { TArtifactKind, TArtifactLink, TArtifactLinkEnds } from 'librechat-data-provider';
import type { MouseEvent, RefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  artifactError,
  useArtifactLinkQuery,
  useSaveArtifactLinkMutation,
  useWithdrawArtifactLinkMutation,
} from '~/data-provider/Exhibits';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import { usePublicLinksOffered } from './offer';
import useLocalize from '~/hooks/useLocalize';
import { hasEnded } from './useLinked';
import { publicUrl } from '../links';
import CopyLink from '../CopyLink';
import Hidden from './Hidden';

const NEWEST = 'newest';
/** Leaves the end as it is, or gives a new link the deployment's default. */
const KEEP = 'keep';
const NO_END = 'none';
const DAYS = ['7', '30', '90', '365'];

type Notice =
  | 'conflict'
  | 'too_many'
  | 'failed'
  | 'disabled'
  | { code: 'invalid_end'; maxDays: number }
  | null;

/** Without `limits`, from an older server, every end is offered and the server decides. */
const isOfferedEnd = (end: string, limits?: TArtifactLinkEnds): boolean => {
  if (end === KEEP || !limits) {
    return true;
  }
  return end === NO_END ? limits.endless : Number(end) <= limits.most;
};

const choiceOf = (link: TArtifactLink | null, shown: number): string => {
  if (!link) {
    return String(shown);
  }
  return link.version === null ? NEWEST : String(link.version);
};

const NOTICES = {
  conflict: 'com_ui_exhibit_public_conflict',
  too_many: 'com_ui_exhibit_public_limited',
  failed: 'com_ui_exhibit_public_failed_save',
  disabled: 'com_ui_exhibit_public_disabled',
} as const;

/**
 * The public link of an artifact, inside its share dialog: anyone with the address can view one
 * version, without an account. Each action applies at once, apart from the dialog's Save.
 */
export default function Section({
  kind,
  shown,
  isLive,
  artifactId,
}: {
  kind: TArtifactKind;
  shown: number;
  /** The page reads live data, which it never does for a visitor. */
  isLive?: boolean;
  artifactId: string;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const id = useId();
  const isOffered = usePublicLinksOffered();
  /** Making or changing a link needs the role's permission. Seeing and withdrawing one only
   *  needs the right to share the artifact, which the dialog around this section stands for. */
  const mayPublish = useHasAccess({
    permissionType: PermissionTypes.ARTIFACTS,
    permission: Permissions.SHARE_PUBLIC,
  });
  const query = useArtifactLinkQuery(artifactId, isOffered);
  const loadFailure = useQueryFailure(query, artifactId);
  const save = useSaveArtifactLinkMutation(artifactId);
  const withdraw = useWithdrawArtifactLinkMutation(artifactId);
  const link = query.data?.link ?? null;
  const limits = query.data?.ends;
  const [choice, setChoice] = useState(() => choiceOf(link, shown));
  const [end, setEnd] = useState(KEEP);
  const [notice, setNotice] = useState<Notice>(null);
  const [isWithdrawing, setWithdrawing] = useState(false);
  const isBusy = save.isLoading || withdraw.isLoading;
  const address = useRef<HTMLInputElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  /** Takes the focus as soon as it is there and can. `from` is the button that was used. */
  const [next, setNext] = useState<{ to: RefObject<HTMLElement>; from?: Element } | null>(null);

  /**
   * Moves the focus on from the button that was used, or from where it falls when that button is
   * turned off or taken away, unless the person has moved on.
   */
  useEffect(() => {
    const element = next?.to.current;
    if (!element || isBusy) {
      return;
    }
    const held = document.activeElement;
    if (!held || held === next?.from || held.contains(element) || held.matches(':disabled')) {
      element.focus();
    }
    setNext(null);
  }, [next, isBusy, link]);

  /** What is on screen follows the link whenever it changes, here or elsewhere. */
  useEffect(() => {
    setChoice(choiceOf(link, shown));
    setEnd(KEEP);
  }, [link, shown]);

  /** The limits may change while the dialog is open. A choice that is gone must not come back
   *  with a later answer, and the button that it had turned on must not take the focus along. */
  useLayoutEffect(() => {
    if (!isOfferedEnd(end, limits)) {
      setEnd(KEEP);
      setNext({ to: address });
    }
  }, [end, limits]);

  if (!isOffered || (!mayPublish && !link)) {
    return null;
  }

  const versions = [...new Set([link?.version ?? shown, shown])].filter(
    (number): number is number => typeof number === 'number',
  );
  const options = [
    ...versions.map((number) => ({
      value: String(number),
      label: localize('com_ui_exhibit_public_version', { 0: String(number) }),
    })),
    { value: NEWEST, label: localize('com_ui_exhibit_public_newest') },
  ];
  const newEnd = limits
    ? localize('com_ui_exhibit_public_end_default_days', { count: limits.usual })
    : localize('com_ui_exhibit_public_end_default');
  const ends = [
    { value: KEEP, label: link ? localize('com_ui_exhibit_public_end_keep') : newEnd },
    ...DAYS.map((days) => ({
      value: days,
      label: localize('com_ui_exhibit_public_days', { 0: days }),
    })),
    { value: NO_END, label: localize('com_ui_exhibit_public_end_none') },
  ].filter(({ value }) => isOfferedEnd(value, limits));
  /** Saving a link that opens nothing makes it rest on this person, also if nothing else changes. */
  const isChanged = !link || link.isBlocked || choice !== choiceOf(link, shown) || end !== KEEP;
  const isEnded = link !== null && hasEnded(link);
  /** With the end it has, such a link would still open nothing, also under another address. */
  const needsEnd = isEnded && end === KEEP;

  const run = (event: MouseEvent<HTMLButtonElement>, replace = false) => {
    const from = event.currentTarget;
    setNotice(null);
    save.mutate(
      {
        seen: link && { linkId: link.linkId, revision: link.revision },
        version: choice === NEWEST ? null : Number(choice),
        ...(end !== KEEP && { days: end === NO_END ? null : Number(end) }),
        ...(replace && { replace }),
      },
      {
        onSuccess: () => {
          setNext({ to: address, from });
          if (replace) {
            showToast({
              status: 'success',
              message: localize('com_ui_exhibit_public_replaced'),
            });
          }
        },
        onError: (error) => {
          setNext({ to: { current: from }, from });
          const failure = artifactError(error);
          if (failure?.code === 'link_conflict') {
            setNotice('conflict');
          } else if (failure?.code === 'invalid_end' && failure.maxDays) {
            setNotice({ code: 'invalid_end', maxDays: failure.maxDays });
          } else if (failure?.code === 'too_many_links') {
            setNotice('too_many');
          } else if (failure?.code === 'links_disabled' || failure?.code === 'forbidden') {
            setNotice('disabled');
          } else {
            setNotice('failed');
          }
        },
      },
    );
  };

  let info: TranslationKeys = 'com_ui_exhibit_public_info';
  if (isEnded) {
    info = mayPublish ? 'com_ui_exhibit_public_ended' : 'com_ui_exhibit_public_ended_withdraw';
  } else if (link?.isBlocked) {
    info = mayPublish ? 'com_ui_exhibit_public_blocked' : 'com_ui_exhibit_public_blocked_withdraw';
  }

  const message = (() => {
    if (notice === null) {
      return null;
    }
    if (typeof notice === 'object') {
      return localize('com_ui_exhibit_public_max_days', { 0: String(notice.maxDays) });
    }
    return localize(NOTICES[notice]);
  })();

  const endText = (value: TArtifactLink) =>
    value.expiresAt
      ? localize('com_ui_exhibit_public_ends', {
          0: new Date(value.expiresAt).toLocaleDateString(),
        })
      : localize('com_ui_exhibit_public_no_end');

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="border-border-light mt-4 space-y-3 border-t pt-4"
    >
      <div>
        <h3 id={`${id}-title`} className="text-sm font-semibold">
          {localize('com_ui_exhibit_public_heading')}
        </h3>
        <p className="text-text-secondary text-xs">{localize(info)}</p>
      </div>
      {query.isLoading && !loadFailure && (
        <Spinner className="size-4" aria-label={localize('com_ui_loading')} />
      )}
      {loadFailure && (
        <ErrorCard
          inline
          message={localize('com_ui_exhibit_public_failed_load')}
          manualRetryFailed={loadFailure.manualRetryFailed}
          action={retryAction(loadFailure, localize('com_ui_retry'))}
        />
      )}
      {query.data != null && (
        <>
          {link && (
            <div className="flex items-center gap-2">
              <Input
                ref={address}
                readOnly
                value={publicUrl(link.linkId)}
                aria-label={localize('com_ui_exhibit_public_address')}
                className="min-w-0 flex-1"
                onFocus={(event) => event.currentTarget.select()}
              />
              <CopyLink url={publicUrl(link.linkId)} />
            </div>
          )}
          {link && (
            <p className="text-text-secondary text-xs" aria-live="polite">
              {link.version === null
                ? localize('com_ui_exhibit_public_follows')
                : localize('com_ui_exhibit_public_shows', { 0: String(link.version) })}
              {!isEnded && ` · ${endText(link)}`}
            </p>
          )}
          {mayPublish && (
            <>
              <Radio
                options={options}
                value={choice}
                onChange={setChoice}
                disabled={isBusy}
                aria-label={localize('com_ui_exhibit_public_which')}
                wrap
              />
              {query.data.hasEmbeds && (
                <Hidden
                  artifactId={artifactId}
                  version={choice === NEWEST ? 'live' : Number(choice)}
                />
              )}
              {choice === NEWEST && (
                <p className="text-text-secondary text-xs">
                  {localize('com_ui_exhibit_public_newest_info')}
                </p>
              )}
              <Dropdown
                value={end}
                onChange={setEnd}
                options={ends}
                variant="field"
                disabled={isBusy}
                ariaLabel={localize('com_ui_exhibit_public_end')}
              />
            </>
          )}
          {!mayPublish && !link?.isBlocked && !isEnded && (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_exhibit_public_withdraw_only')}
            </p>
          )}
          <p className="text-text-secondary text-xs">
            {localize(
              kind === 'react' ? 'com_ui_exhibit_public_built' : 'com_ui_exhibit_public_files',
            )}
          </p>
          {isLive && (
            <p className="text-text-secondary text-xs">{localize('com_ui_exhibit_public_live')}</p>
          )}
          {link && (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_exhibit_public_old_versions')}
            </p>
          )}
          {message && (
            <p role="alert" className="text-text-primary text-sm">
              {message}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {mayPublish && (
              <Button
                ref={primary}
                type="button"
                size="sm"
                disabled={isBusy || !isChanged || needsEnd}
                onClick={run}
              >
                {localize(link ? 'com_ui_exhibit_public_save' : 'com_ui_exhibit_public_make')}
              </Button>
            )}
            {mayPublish && link && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isBusy || needsEnd}
                onClick={(event) => run(event, true)}
              >
                {localize('com_ui_exhibit_public_replace')}
              </Button>
            )}
            {link && !isWithdrawing && (
              <Button
                ref={opener}
                type="button"
                size="sm"
                variant="outline"
                disabled={isBusy}
                onClick={() => {
                  setWithdrawing(true);
                  setNext({ to: cancel });
                }}
              >
                {localize('com_ui_exhibit_public_withdraw')}
              </Button>
            )}
          </div>
          {link && isWithdrawing && (
            <div
              role="group"
              aria-label={localize('com_ui_exhibit_public_withdraw')}
              className="space-y-2"
            >
              <p className="text-sm">{localize('com_ui_exhibit_public_withdraw_info')}</p>
              <div className="flex gap-2">
                <Button
                  ref={cancel}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setWithdrawing(false);
                    setNext({ to: opener });
                  }}
                >
                  {localize('com_ui_cancel')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={isBusy}
                  onClick={(event) => {
                    const from = event.currentTarget;
                    withdraw.mutate(undefined, {
                      onSuccess: () => {
                        setWithdrawing(false);
                        setNext({ to: primary, from });
                      },
                      onError: () => {
                        setNotice('failed');
                        setNext({ to: { current: from }, from });
                      },
                    });
                  }}
                >
                  {localize('com_ui_exhibit_public_withdraw_confirm')}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
