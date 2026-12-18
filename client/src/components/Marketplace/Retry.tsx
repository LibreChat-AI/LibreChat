import { useEffect, useRef, useState } from 'react';
import { RotateCw } from 'lucide-react';
import { Button } from '@librechat/client';
import type { ComponentProps } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

const HOLD = 1000;

/** True while `working`, and for one second after a press, so a quick refetch still shows one full turn. */
export function useHold(working = false) {
  const [held, setHeld] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const press = () => {
    clearTimeout(timer.current);
    setHeld(true);
    timer.current = setTimeout(() => setHeld(false), HOLD);
  };
  return { busy: working || held, press };
}

type Props = Pick<ComponentProps<typeof Button>, 'variant' | 'size' | 'className'> & {
  onClick: () => unknown;
  /** The work behind the button; it keeps spinning and disabled for as long as this is true. */
  working?: boolean;
  label?: TranslationKeys;
};

/** The retry and refresh button: the icon turns once on click, and the button holds disabled for at least a second. */
export default function Retry({
  onClick,
  working,
  label = 'com_ui_retry',
  variant = 'outline',
  size = 'sm',
  className,
}: Props) {
  const localize = useLocalize();
  const { busy, press } = useHold(working);
  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      className={className}
      disabled={busy}
      onClick={() => {
        press();
        void onClick();
      }}
    >
      <RotateCw
        className={busy ? 'size-4 motion-safe:animate-spin' : 'size-4'}
        aria-hidden="true"
      />
      {localize(label)}
    </Button>
  );
}
