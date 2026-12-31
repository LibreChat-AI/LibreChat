import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import axios from 'axios';
import { Button, Spinner } from '@librechat/client';
import type { BrowserAnswer } from '../live/browser';
import type { Desk, PageReply } from '../live/desk';
import type { TranslationKeys } from '~/hooks';
import type { Proposal } from './proposal';
import { artifactError, isArtifactBlocked, isArtifactGone } from '~/data-provider/Exhibits';
import { useGetStartupConfig, useGetUserQuery } from '~/data-provider';
import { useRecords } from '~/data-provider/Exhibits/records';
import { checkBrowser } from '../live/browser';
import useLocalize from '~/hooks/useLocalize';
import { propose } from './proposal';
import Review from './Review';

interface Props {
  artifactId: string;
  version: number;
  origin: string;
  desk: Desk;
  isHidden: boolean;
  onReload: () => void;
}

const declined: PageReply = { answer: { ok: false, code: 'declined' } };
const off: PageReply = { answer: { ok: false, code: 'off' } };

function problemFor(error: unknown): TranslationKeys {
  if (isArtifactBlocked(error)) {
    return 'com_ui_exhibit_record_blocked';
  }
  switch (artifactError(error)?.code) {
    case 'record_too_large':
      return 'com_ui_exhibit_record_large';
    case 'records_full':
      return 'com_ui_exhibit_record_full';
    case 'too_many_record_changes':
      return 'com_ui_exhibit_record_limit';
    case 'record_conflict':
      return 'com_ui_exhibit_record_conflict';
    default:
      return 'com_ui_exhibit_record_failed';
  }
}

interface SessionProps extends Pick<Props, 'artifactId' | 'version' | 'desk' | 'isHidden'> {
  viewer: string;
  refresh: number;
  close: (revoked: boolean) => void;
}

/** Mount only after approval. Unmounting releases the snapshot and cancels unconfirmed proposals. */
function Session({ artifactId, version, viewer, refresh, close, isHidden, desk }: SessionProps) {
  const localize = useLocalize();
  const [proposal, setProposal] = useState<Proposal>();
  const pending = useRef<Proposal>();
  const hide = useRef<HTMLButtonElement>(null);
  const { query, save, data } = useRecords({ artifactId, version, viewer }, refresh);
  const { error, isError } = query;
  const lost =
    isError &&
    (isArtifactGone(error) ||
      (axios.isAxiosError(error) &&
        (error.response?.status === 401 || error.response?.status === 404)));
  const { reset } = save;

  useLayoutEffect(() => {
    if (lost) {
      close(true);
    }
  }, [close, lost]);
  useLayoutEffect(() => () => pending.current?.finish(declined), []);

  useLayoutEffect(() => {
    if (isHidden || lost || (!data && !isError)) {
      return;
    }
    return desk.serve(async (call, signal) => {
      if (!data || isError) {
        return { answer: { ok: false, code: 'failed' }, refresh };
      }
      if (call.name === 'records') {
        const { rows, canAdd, canEdit } = data;
        return {
          answer: {
            ok: true,
            result: { content: [], structuredContent: { rows, canAdd, canEdit } },
          },
          refresh,
        };
      }
      if (pending.current || signal.aborted) {
        return { answer: { ok: false, code: 'busy' } };
      }
      const candidate = propose(call, data);
      if (!candidate) {
        return { answer: { ok: false, code: 'invalid_params' } };
      }
      return new Promise<PageReply>((resolve) => {
        const cancel = () => finish(declined);
        const finish = (reply: PageReply) => {
          signal.removeEventListener('abort', cancel);
          if (pending.current?.finish === finish) {
            pending.current = undefined;
            setProposal(undefined);
            reset();
          }
          resolve(reply);
        };
        signal.addEventListener('abort', cancel, { once: true });
        pending.current = { ...candidate, finish };
        setProposal(pending.current);
      });
    });
  }, [desk, refresh, data, isError, isHidden, lost, reset]);

  function controls() {
    if (isError) {
      return (
        <>
          <span role="alert">{localize('com_ui_exhibit_records_disconnected')}</span>
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </>
      );
    }
    if (!data) {
      return <Spinner className="size-4" aria-label={localize('com_ui_loading')} />;
    }
    if (!proposal || isHidden) {
      return (
        <span>
          {localize('com_ui_exhibit_record_count', { 0: String(data.rows?.length ?? 0) })}
        </span>
      );
    }
    const { change, before, finish } = proposal;
    const allowed = change.action === 'add' ? data.canAdd : data.canEdit;
    const outdated =
      before && !data.rows?.some((row) => row.id === before.id && row.revision === before.revision);
    let problem = save.isError ? problemFor(save.error) : undefined;
    if (!allowed) {
      problem = 'com_ui_exhibit_record_readonly';
    } else if (outdated) {
      problem = 'com_ui_exhibit_record_conflict';
    }
    const submit = () => {
      if (proposal !== pending.current || save.isLoading || !allowed || outdated) {
        return;
      }
      save.mutate(change, {
        onSuccess: () =>
          finish({
            answer: { ok: true, result: { content: [], structuredContent: { saved: true } } },
          }),
      });
    };
    return (
      <Review
        proposal={proposal}
        saving={save.isLoading}
        disabled={!allowed || !!outdated}
        onSave={submit}
        onCancel={() => finish(declined)}
        onClosed={() => hide.current?.focus()}
        problem={!save.isLoading && problem ? localize(problem) : undefined}
      />
    );
  }

  return (
    <>
      {controls()}
      <Button
        size="sm"
        variant="ghost"
        className="ms-auto"
        ref={hide}
        disabled={save.isLoading}
        onClick={() => close(false)}
      >
        {localize('com_ui_exhibit_records_hide')}
      </Button>
    </>
  );
}

/** Only the signed-in panel of the current version has this channel. */
export default function Access({ origin, onReload, ...page }: Props) {
  const localize = useLocalize();
  const { data: startup } = useGetStartupConfig();
  const { data: user } = useGetUserQuery();
  const viewer = user?.id;
  const refresh = startup?.exhibitsRecords?.refreshSeconds;
  const [browser, setBrowser] = useState<BrowserAnswer | 'checking' | 'closed'>();
  const [approved, setApproved] = useState<string>();
  const { desk, version } = page;
  const close = useCallback(
    (revoked: boolean) => {
      setApproved(undefined);
      setBrowser(revoked ? 'closed' : undefined);
      onReload();
    },
    [onReload],
  );

  /** Unload code that has seen data when consent ends or the session changes. */
  useLayoutEffect(() => {
    if (approved && (approved !== viewer || !refresh)) {
      close(true);
    }
  }, [approved, close, refresh, viewer]);

  useLayoutEffect(() => {
    if (startup && (!refresh || browser === 'closed' || browser === 'other')) {
      return desk.serve(async () => off);
    }
  }, [browser, desk, refresh, startup]);

  const show = async () => {
    setBrowser('checking');
    const answer = await checkBrowser(origin, browser === 'unproven');
    setBrowser(answer);
    if (answer === 'able') {
      setApproved(viewer);
    }
  };

  function controls() {
    if (!startup) {
      return <Spinner className="size-4" aria-label={localize('com_ui_loading')} />;
    }
    if (!refresh) {
      return localize('com_ui_exhibit_records_off');
    }
    if (browser === 'closed') {
      return localize('com_ui_exhibit_records_closed');
    }
    if (browser === 'other') {
      return localize('com_ui_exhibit_live_browser');
    }
    if (browser === 'checking') {
      return localize('com_ui_exhibit_live_checking');
    }
    if (viewer && approved === viewer && browser === 'able') {
      return <Session {...page} viewer={viewer} refresh={refresh} close={close} />;
    }
    return (
      <>
        <span className="flex-1">
          {localize(
            browser === 'unproven'
              ? 'com_ui_exhibit_live_unproven'
              : 'com_ui_exhibit_records_permission',
            { 0: String(version) },
          )}
        </span>
        <Button size="sm" variant="outline" disabled={!viewer} onClick={show}>
          {localize(browser === 'unproven' ? 'com_ui_retry' : 'com_ui_exhibit_records_show')}
        </Button>
      </>
    );
  }

  return (
    <div
      className="border-border-light bg-surface-primary text-text-secondary flex shrink-0 flex-wrap items-center gap-2 border-t px-3 py-2 text-sm"
      role="status"
    >
      {controls()}
    </div>
  );
}
