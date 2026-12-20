import { useId } from 'react';
import { useAtom } from 'jotai';
import { Switch } from '@librechat/client';
import { analyticsConsentAtom } from '~/store/analytics';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

/** Changes the answer given to the analytics consent banner. Shown only when the
 *  deployment configured Google Tag Manager. Loading happens in `useAnalytics`;
 *  turning it off cannot unload a container already on the page, which the
 *  description tells the reader a reload completes. */
export default function AnalyticsConsentToggle() {
  const localize = useLocalize();
  const id = useId();
  const [consent, setConsent] = useAtom(analyticsConsentAtom);
  const labelId = `${id}-label`;
  const descriptionId = `${id}-description`;

  return (
    <Row
      id={labelId}
      htmlFor={id}
      label={localize('com_ui_analytics_consent_setting')}
      info={localize('com_ui_analytics_consent_setting_description')}
    >
      <span id={descriptionId} className="sr-only">
        {localize('com_ui_analytics_consent_setting_description')}
      </span>
      <Switch
        id={id}
        checked={consent === 'granted'}
        onCheckedChange={(checked: boolean) => setConsent(checked ? 'granted' : 'denied')}
        aria-labelledby={labelId}
        aria-describedby={descriptionId}
        data-testid="analytics-consent-switch"
      />
    </Row>
  );
}
