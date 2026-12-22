import { useSetRecoilState } from 'recoil';
import { Switch } from '@librechat/client';
import { useLocalize, useClientResize } from '~/hooks';
import Row from '~/components/Nav/Settings/Row';
import store from '~/store';

const getInfoKey = (isSupported: boolean, isEnforced: boolean, isConfigUnavailable: boolean) => {
  if (!isSupported) {
    return 'com_nav_info_client_image_resize_unsupported' as const;
  }
  if (isConfigUnavailable) {
    return 'com_nav_info_client_image_resize_unavailable' as const;
  }
  if (isEnforced) {
    return 'com_nav_info_client_image_resize_enforced' as const;
  }
  return 'com_nav_info_client_image_resize' as const;
};

export default function ImageResize() {
  const localize = useLocalize();
  const setUserPreference = useSetRecoilState(store.clientImageResize);
  const { isEnabled, isEnforced, isSupported, isConfigPending, isConfigUnavailable } =
    useClientResize();

  const labelId = 'clientImageResize-label';
  const infoKey = getInfoKey(isSupported, isEnforced, isConfigUnavailable);

  return (
    <Row
      id={labelId}
      htmlFor="clientImageResize"
      label={localize('com_nav_client_image_resize')}
      info={localize(infoKey)}
    >
      <Switch
        id="clientImageResize"
        checked={isEnabled}
        onCheckedChange={setUserPreference}
        disabled={isEnforced || !isSupported || isConfigUnavailable || isConfigPending}
        aria-busy={isConfigPending}
        data-testid="clientImageResize"
        aria-labelledby={labelId}
      />
    </Row>
  );
}
