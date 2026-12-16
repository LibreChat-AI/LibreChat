import { Alert } from '@librechat/client';
import type { AlertProps } from '@librechat/client';
import cn from '~/utils/cn';

export const ErrorMessage = ({
  children,
  className,
  ...props
}: Pick<AlertProps, 'children' | 'className'> & { 'data-testid'?: string }) => (
  <Alert
    variant="error"
    icon={false}
    aria-live="assertive"
    elevation="raised"
    size="roomy"
    className={cn('mt-6 wrap-anywhere', className)}
    {...props}
  >
    {children}
  </Alert>
);
