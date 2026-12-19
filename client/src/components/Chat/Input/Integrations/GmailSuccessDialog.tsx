import React from 'react';
import { CheckCircle, Mail } from 'lucide-react';
import {
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  OGDialogDescription,
  OGDialogFooter,
  Button,
} from '@librechat/client';
import { useLocalize } from '~/hooks';

interface GmailSuccessDialogProps {
  email: string | null;
  onClose: () => void;
}

const GmailSuccessDialog: React.FC<GmailSuccessDialogProps> = ({ email, onClose }) => {
  const localize = useLocalize();
  if (!email) return null;

  return (
    <OGDialog open={!!email} onOpenChange={(open) => !open && onClose()}>
      <OGDialogContent className="max-w-md focus:outline-none">
        <OGDialogHeader>
          <OGDialogTitle className="flex items-center gap-2">
            <Mail className="h-5 w-5 text-red-500" />
            {localize('com_ui_integration_dialog_title', { 0: 'Gmail' })}
          </OGDialogTitle>
          <OGDialogDescription>
            {localize('com_ui_integration_connected', { 0: 'Gmail' })}
          </OGDialogDescription>
        </OGDialogHeader>

        <div className="flex flex-col items-center justify-center py-6 text-center">
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-green-100 dark:bg-green-900/30">
            <CheckCircle className="h-8 w-8 text-green-600 dark:text-green-400" />
          </div>
          <h3 className="text-text-primary mb-2 text-xl font-semibold">
            {localize('com_ui_integration_connected_title', { 0: 'Gmail' })}
          </h3>
          <p className="text-text-secondary">
            {localize('com_ui_integration_email_prefix')}{' '}
            <span className="text-text-primary font-medium">{email}</span>
          </p>
        </div>

        <OGDialogFooter>
          <Button variant="submit" onClick={onClose}>
            {localize('com_ui_done')}
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
};

export default GmailSuccessDialog;
