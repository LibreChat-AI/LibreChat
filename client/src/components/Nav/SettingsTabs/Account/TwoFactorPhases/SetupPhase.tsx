import React from 'react';
import { QrCode } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import { useLocalize } from '~/hooks';

interface SetupPhaseProps {
  onNext: () => void;
  onError: (error: Error) => void;
  isGenerating: boolean;
  onGenerate: () => void;
}

export const SetupPhase: React.FC<SetupPhaseProps> = ({ isGenerating, onGenerate }) => {
  const localize = useLocalize();

  return (
    <div className="text-text-primary space-y-6">
      <p className="text-text-secondary text-sm">{localize('com_ui_2fa_account_security')}</p>
      <Button variant="submit" onClick={onGenerate} className="flex w-full" disabled={isGenerating}>
        {isGenerating ? (
          <Spinner className="size-5" />
        ) : (
          <QrCode className="size-5" aria-hidden="true" />
        )}
        {isGenerating ? localize('com_ui_generating') : localize('com_ui_generate_qrcode')}
      </Button>
    </div>
  );
};
