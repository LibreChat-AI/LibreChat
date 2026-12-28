import { useAtom } from 'jotai';
import { Dropdown, toastPositions, useToastContext } from '@librechat/client';
import type { ToastPosition } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { notificationPositionAtom } from '~/store/notificationPosition';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

const labels: Record<ToastPosition, TranslationKeys> = {
  'top-left': 'com_nav_notification_position_top_left',
  'top-center': 'com_nav_notification_position_top_center',
  'top-right': 'com_nav_notification_position_top_right',
  'bottom-left': 'com_nav_notification_position_bottom_left',
  'bottom-center': 'com_nav_notification_position_bottom_center',
  'bottom-right': 'com_nav_notification_position_bottom_right',
};

const labelId = 'notification-position-label';

export default function NotificationPosition() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [position, setPosition] = useAtom(notificationPositionAtom);

  const choose = (value: string) => {
    setPosition(value as ToastPosition);
    showToast({
      id: 'notification-position',
      message: localize('com_nav_notification_position_sample'),
      status: 'info',
    });
  };

  return (
    <Row id={labelId} label={localize('com_nav_notification_position')}>
      <Dropdown
        value={position}
        options={toastPositions.map((value) => ({ value, label: localize(labels[value]) }))}
        onChange={choose}
        testId="notification-position-selector"
        sizeClasses="w-[150px]"
        className="z-50"
        aria-labelledby={labelId}
      />
    </Row>
  );
}
