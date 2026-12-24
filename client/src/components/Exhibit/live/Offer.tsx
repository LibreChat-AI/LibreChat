import { useId } from 'react';
import { Checkbox, Tag } from '@librechat/client';
import type { TLiveOffer, TLiveParam } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import useLocalize from '~/hooks/useLocalize';
import reveal from './reveal';

const OWNERS: Record<TLiveOffer['owner'], TranslationKeys> = {
  deployment: 'com_ui_exhibit_live_owner_deployment',
  viewer: 'com_ui_exhibit_live_owner_viewer',
  other: 'com_ui_exhibit_live_owner_someone',
};

/** Text as it is, everything else as it is sent. Each has a box of its own, so none can imitate another. */
const written = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2);

function useRange(): (param: TLiveParam) => string {
  const localize = useLocalize();
  return (param) => {
    switch (param.type) {
      case 'boolean':
        return localize('com_ui_exhibit_live_param_boolean');
      case 'date':
        return localize('com_ui_exhibit_live_param_date', { 0: param.min, 1: param.max });
      case 'integer':
        return localize('com_ui_exhibit_live_param_integer', {
          0: String(param.min),
          1: String(param.max),
        });
      case 'enum':
        return '';
    }
  };
}

function Entry({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
      <dt className="text-text-secondary shrink-0 wrap-anywhere sm:w-28">{reveal(name)}</dt>
      <dd className="min-w-0 grow">{children}</dd>
    </div>
  );
}

const TEXT = 'font-mono text-xs whitespace-pre-wrap wrap-anywhere';

/** One call that a page may make, complete: nothing is shortened, and nothing is left out. */
export default function Offer({
  offer,
  isNew,
  isChosen,
  onChoose,
}: {
  offer: TLiveOffer;
  isNew: boolean;
  isChosen: boolean;
  onChoose: (isChosen: boolean) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const range = useRange();
  const { server, tool, owner, ownerName, isShared, getsSignIn, kind, params } = offer;
  const fixed = Object.entries(offer.arguments);
  const chosen = Object.entries(params);
  return (
    <li className="border-border-light flex gap-3 rounded-lg border p-3">
      <Checkbox
        checked={isChosen}
        aria-labelledby={`${id}-name`}
        aria-describedby={`${id}-about`}
        onCheckedChange={(next) => onChoose(next === true)}
        className="mt-0.5"
      />
      <div className="flex min-w-0 grow flex-col gap-2 text-sm">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span id={`${id}-name`} dir="ltr" className="font-medium wrap-anywhere">
            {reveal(server)} · {reveal(tool)}
          </span>
          {isNew && <Tag variant="info" label={localize('com_ui_exhibit_live_new')} />}
        </div>
        <div id={`${id}-about`} className="text-text-secondary flex flex-col gap-1 text-xs">
          <p>
            {localize(OWNERS[owner])}
            {isShared && ` ${localize('com_ui_exhibit_live_account')}`}
          </p>
          {ownerName && (
            <p>
              {localize('com_ui_exhibit_live_owner_name')}{' '}
              <bdi className="text-text-primary font-medium wrap-anywhere">{reveal(ownerName)}</bdi>
            </p>
          )}
          {getsSignIn && <p>{localize('com_ui_exhibit_live_sign_in')}</p>}
          {kind === 'silent' && (
            <p className="text-status-warning">{localize('com_ui_exhibit_live_silent')}</p>
          )}
        </div>
        {fixed.length > 0 && (
          <dl className="flex flex-col gap-1.5">
            {fixed.map(([name, value]) => (
              <Entry key={name} name={name}>
                <pre dir="ltr" className={`bg-surface-secondary rounded-md px-2 py-1 ${TEXT}`}>
                  {reveal(written(value))}
                </pre>
              </Entry>
            ))}
          </dl>
        )}
        {chosen.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <p className="text-text-secondary text-xs">
              {localize('com_ui_exhibit_live_page_chooses')}
            </p>
            <dl className="flex flex-col gap-1.5">
              {chosen.map(([name, param]) => (
                <Entry key={name} name={name}>
                  {param.type === 'enum' ? (
                    <ul dir="ltr" className="flex flex-wrap gap-1">
                      {param.values.map((value) => (
                        <li
                          key={`${typeof value}:${value}`}
                          className={`bg-surface-secondary rounded-md px-1.5 py-0.5 ${TEXT}`}
                        >
                          {reveal(String(value))}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="text-xs">{range(param)}</span>
                  )}
                </Entry>
              ))}
            </dl>
          </div>
        )}
      </div>
    </li>
  );
}
