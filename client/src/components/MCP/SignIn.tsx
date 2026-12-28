import { useState, useRef, useEffect } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { QrCode, ExternalLink } from 'lucide-react';
import { CopyButton } from '@librechat/chat/components';
import { Input, Button, OGDialogFooter, TooltipAnchor } from '@librechat/client';
import { useLocalize, useCopyToClipboard } from '~/hooks';
import Collapse from '~/components/ui/Collapse';

/**
 * The sign-in step of a server's dialog: continue in this browser, copy the link to open it
 * elsewhere, or scan it with a phone. The dialog moves on by itself once the provider answers.
 */
export default function SignIn({ url, onCancel }: { url: string; onCancel: () => void }) {
  const localize = useLocalize();
  const linkRef = useRef<HTMLAnchorElement>(null);
  const [copying, setCopying] = useState(false);
  const [showQR, setShowQR] = useState(false);
  const copy = useCopyToClipboard({ text: url });
  const qrLabel = localize(showQR ? 'com_ui_hide_qr' : 'com_ui_show_qr');

  /** The step replaces the button that had focus. */
  useEffect(() => linkRef.current?.focus(), []);

  return (
    <>
      <div className="-mx-1 flex min-h-0 min-w-0 flex-col overflow-y-auto px-1">
        <Collapse open={showQR}>
          <div className="flex flex-col items-center gap-2 pb-4">
            <div className="bg-surface-qr border-border-light max-w-full min-w-0 rounded-2xl border p-3">
              {/* size is only the no-CSS fallback; the rem width is what renders, so the code
                  follows the dialog. */}
              <QRCodeSVG
                value={url}
                size={150}
                className="h-auto w-[9.375rem] max-w-full"
                marginSize={2}
                title={localize('com_ui_mcp_oauth_qr_code_description')}
              />
            </div>
            <span className="text-text-secondary text-xs">
              {localize('com_ui_mcp_oauth_scan_qr')}
            </span>
          </div>
        </Collapse>
        <p className="text-text-secondary text-sm">{localize('com_ui_mcp_sign_in_description')}</p>
        <div className="flex items-center gap-2 pt-4 pb-1">
          <div className="relative min-w-0 flex-1">
            <Input
              type="text"
              readOnly
              dir="ltr"
              value={url}
              aria-label={localize('com_ui_copy_link')}
              onFocus={(event) => event.currentTarget.select()}
              variant="seated"
              data-testid="mcp-oauth-url"
            />
            <CopyButton
              iconOnly
              isCopied={copying}
              label={localize('com_ui_copy_link')}
              onClick={() => {
                if (!copying) {
                  copy(setCopying);
                }
              }}
              className="absolute inset-e-1 top-1/2 -translate-y-1/2"
            />
          </div>
          <TooltipAnchor
            description={qrLabel}
            side="top"
            render={
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="shrink-0"
                aria-expanded={showQR}
                aria-label={qrLabel}
                onClick={() => setShowQR((value) => !value)}
              >
                <QrCode className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        </div>
      </div>
      <OGDialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          {localize('com_ui_cancel')}
        </Button>
        <Button asChild variant="submit">
          {/* A real anchor navigates with genuine user activation everywhere; a scripted
             click() carries no user activation in WebKit and reaches Electron shells as a
             window-open request nothing may handle. See #18252. */}
          <a ref={linkRef} data-autofocus href={url} target="_blank" rel="noopener noreferrer">
            {localize('com_ui_mcp_sign_in')}
            <ExternalLink className="size-theme-icon shrink-0" aria-hidden="true" />
          </a>
        </Button>
      </OGDialogFooter>
    </>
  );
}
