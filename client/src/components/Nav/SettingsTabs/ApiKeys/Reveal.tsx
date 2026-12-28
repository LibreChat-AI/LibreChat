import { useState } from 'react';
import { CopyButton } from '@librechat/chat/components';
import { Alert, Button, Label, OGDialogFooter, SecretInput } from '@librechat/client';
import type { TAgentApiKeyCreateResponse } from 'librechat-data-provider';
import { useLocalize, useCopyToClipboard } from '~/hooks';

type RevealProps = {
  createdKey: TAgentApiKeyCreateResponse;
  onDone: () => void;
};

export default function Reveal({ createdKey, onDone }: RevealProps) {
  const localize = useLocalize();
  const [isCopied, setIsCopied] = useState(false);
  const copyToClipboard = useCopyToClipboard({ text: createdKey.key });

  return (
    <div className="min-w-0 space-y-4">
      <Alert variant="warning" role="note">
        {localize('com_ui_api_key_warning')}
      </Alert>
      <div className="space-y-2">
        <Label variant="field" htmlFor="reveal-api-key">
          {localize('com_ui_your_api_key')}
        </Label>
        <SecretInput
          id="reveal-api-key"
          readOnly
          value={createdKey.key}
          className="font-mono"
          aria-label={localize('com_ui_your_api_key')}
          copyButton={
            <CopyButton iconOnly isCopied={isCopied} onClick={() => copyToClipboard(setIsCopied)} />
          }
        />
      </div>
      <OGDialogFooter>
        <Button variant="submit" onClick={onDone}>
          {localize('com_ui_done')}
        </Button>
      </OGDialogFooter>
    </div>
  );
}
