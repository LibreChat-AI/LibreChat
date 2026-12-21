import { Input, floatingLabel } from '@librechat/client';
import { useLocalize } from '~/hooks';

export const isBackupCode = (code: string): boolean =>
  /^(?:[a-f0-9]{8}|[a-f0-9]{32})$/.test(code.trim());

export default function BackupCodeInput({
  value,
  onChange,
  invalid = false,
  floating = false,
}: {
  value: string;
  onChange: (value: string) => void;
  invalid?: boolean;
  /** Draws the field with a floating "Backup code" label, as the sign-in screen does. */
  floating?: boolean;
}) {
  const localize = useLocalize();
  const input = (
    <Input
      id={floating ? 'backup-code' : undefined}
      variant={floating ? 'floating' : undefined}
      placeholder={floating ? ' ' : undefined}
      aria-label={localize('com_ui_backup_code_verification_required')}
      aria-invalid={invalid || undefined}
      aria-describedby={invalid ? 'two-factor-error' : undefined}
      value={value}
      onChange={(event) => onChange(event.target.value.trim())}
      autoComplete="one-time-code"
      autoCapitalize="none"
      spellCheck={false}
    />
  );
  if (!floating) {
    return input;
  }
  return (
    <div className="relative w-full">
      {input}
      <label htmlFor="backup-code" className={floatingLabel}>
        {localize('com_auth_backup_code')}
      </label>
    </div>
  );
}
