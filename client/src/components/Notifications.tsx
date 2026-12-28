import { useAtomValue } from 'jotai';
import { Toaster } from '@librechat/client';
import { notificationPositionAtom } from '~/store/notificationPosition';

/** The toasts of one window, where the reader chose to have them. */
export default function Notifications({ container }: { container?: HTMLElement }) {
  const position = useAtomValue(notificationPositionAtom);
  return <Toaster container={container} position={position} />;
}
