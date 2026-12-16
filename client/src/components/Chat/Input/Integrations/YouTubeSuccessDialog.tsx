import React from 'react';
import { CheckCircle, Video } from 'lucide-react';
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

interface YouTubeSuccessDialogProps {
  email: string | null;
  channelTitle?: string | null;
  onClose: () => void;
}

const YouTubeSuccessDialog: React.FC<YouTubeSuccessDialogProps> = ({
  email,
  channelTitle,
  onClose,
}) => {
  const localize = useLocalize();
  if (!email) return null;

  return (
    <OGDialog open={!!email} onOpenChange={(open) => !open && onClose()}>
      <OGDialogContent className="max-w-md focus:outline-none">
        <OGDialogHeader>
          <OGDialogTitle className="flex items-center gap-2">
            <Video className="h-5 w-5 text-red-600" />
            {localize('com_ui_integration_dialog_title', { 0: 'YouTube' })}
          </OGDialogTitle>
          <OGDialogDescription>
            {localize('com_ui_integration_connected', { 0: 'YouTube' })}
          </OGDialogDescription>
        </OGDialogHeader>

        <div className="flex flex-col items-center justify-center py-6 text-center">
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-green-100 dark:bg-green-900/30">
            <CheckCircle className="h-8 w-8 text-green-600 dark:text-green-400" />
          </div>
          <h3 className="text-text-primary mb-2 text-xl font-semibold">
            {localize('com_ui_integration_connected_title', { 0: 'YouTube' })}
          </h3>
          <p className="text-text-secondary">
            {localize('com_ui_integration_account_prefix')}{' '}
            <span className="text-text-primary font-medium">{email}</span>
          </p>
          {channelTitle && (
            <p className="text-text-secondary mt-2">
              {localize('com_ui_integration_channel_prefix')}{' '}
              <span className="text-text-primary font-medium">{channelTitle}</span>
            </p>
          )}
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

export default YouTubeSuccessDialog;
