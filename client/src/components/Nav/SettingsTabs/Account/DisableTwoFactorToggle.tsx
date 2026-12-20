import React from 'react';
import { Button, TooltipAnchor } from '@librechat/client';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

interface DisableTwoFactorToggleProps {
  enabled: boolean;
  required?: boolean;
  onChange: () => void;
  disabled?: boolean;
  buttonRef?: React.RefObject<HTMLButtonElement>;
}

export const DisableTwoFactorToggle: React.FC<DisableTwoFactorToggleProps> = ({
  enabled,
  required,
  onChange,
  disabled,
  buttonRef,
}) => {
  const localize = useLocalize();
  const isDisableBlockedByPolicy = enabled && required === true;
  const buttonLabel = enabled ? localize('com_ui_2fa_disable') : localize('com_ui_2fa_enable');
  const actionButton = (
    <Button
      ref={buttonRef}
      variant="outline"
      onClick={isDisableBlockedByPolicy ? undefined : onChange}
      disabled={disabled}
      aria-disabled={isDisableBlockedByPolicy || disabled || undefined}
      className={isDisableBlockedByPolicy ? 'cursor-not-allowed' : undefined}
      aria-haspopup="dialog"
      aria-controls="two-factor-authentication-dialog"
    >
      {buttonLabel}
    </Button>
  );

  return (
    <Row
      label={localize('com_nav_2fa')}
      description={enabled ? localize('com_ui_on') : localize('com_ui_off')}
    >
      {isDisableBlockedByPolicy ? (
        <TooltipAnchor
          description={localize('com_ui_2fa_required')}
          aria-label={`${buttonLabel}: ${localize('com_ui_2fa_required')}`}
          data-testid="required-2fa-disable-control"
          className="inline-flex cursor-not-allowed"
          render={actionButton}
        />
      ) : (
        actionButton
      )}
    </Row>
  );
};
