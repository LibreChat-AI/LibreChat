import React from 'react';
import { Download } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';

interface BackupPhaseProps {
  onNext: () => void;
  onError: (error: Error) => void;
  backupCodes: string[];
  onDownload: () => void;
  downloaded: boolean;
  isCompleting?: boolean;
}

export const BackupPhase: React.FC<BackupPhaseProps> = ({
  backupCodes,
  onDownload,
  downloaded,
  onNext,
  isCompleting = false,
}) => {
  const localize = useLocalize();

  return (
    <div className="text-text-primary space-y-6">
      <p className="text-text-primary text-sm break-keep">
        {localize('com_ui_download_backup_tooltip')}
      </p>
      <div className="bg-surface-secondary grid grid-cols-1 gap-4 rounded-xl p-4">
        {backupCodes.map((code, index) => (
          <div key={code} className="bg-surface-tertiary min-w-0 rounded-lg p-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-text-primary shrink-0 text-sm">#{index + 1}</span>
              <span className="text-text-primary min-w-0 font-mono text-sm break-all">{code}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="flex gap-4">
        <Button
          variant="outline"
          onClick={onDownload}
          className="flex-1"
          aria-label={localize('com_ui_download_backup')}
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          <span className="hidden sm:inline">{localize('com_ui_download_backup')}</span>
        </Button>
        <Button
          variant="submit"
          onClick={onNext}
          disabled={!downloaded || isCompleting}
          className="flex-1"
        >
          {isCompleting ? localize('com_ui_loading') : localize('com_ui_complete_setup')}
        </Button>
      </div>
    </div>
  );
};
