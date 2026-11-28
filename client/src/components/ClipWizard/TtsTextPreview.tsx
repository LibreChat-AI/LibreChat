import { useState } from 'react';
import { Button, Spinner } from '@librechat/client';
import type { TClipWizardTextPreviewResponse } from 'librechat-data-provider';
import { useClipTtsTextMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

/** The acceptance sentence of the Persian TTS test, so a deployer can try the rewrite at once. */
const SAMPLE =
  'سلام، وقت بخیر. درخواستِ آقای قاسمی برای ۲۸ آبان، ساعت ۱۴:۳۰ ثبت شد. مبلغ ۱٬۲۵۰٬۰۰۰ تومان است. اگه پیامک نیومد، توی پنل VMware وضعیت تیکت رو چک کنید.';

/**
 * Shows how the pronunciation optimization rewrites a text, before any voice speaks it. Shown
 * only while the chosen voice reads the optimized text.
 */
export default function TtsTextPreview() {
  const localize = useLocalize();
  const [text, setText] = useState(SAMPLE);
  const [result, setResult] = useState<TClipWizardTextPreviewResponse | undefined>();
  const [failed, setFailed] = useState(false);
  const preview = useClipTtsTextMutation();

  const run = () => {
    setFailed(false);
    preview.mutate(
      { text },
      { onSuccess: setResult, onError: () => setFailed(true) },
    );
  };

  return (
    <div className="border-border-light flex flex-col gap-2 rounded-lg border px-3 py-2" data-testid="clipwizard-tts-text">
      <p className="text-sm font-medium">{localize('com_clipwizard_tts_text_title')}</p>
      <p className="text-text-secondary text-xs">{localize('com_clipwizard_tts_text_hint')}</p>
      <textarea
        className="border-border-light bg-transparent min-h-[72px] rounded-md border p-2 text-sm"
        dir="auto"
        maxLength={2000}
        value={text}
        aria-label={localize('com_clipwizard_tts_text_input')}
        onChange={(event) => setText(event.target.value)}
      />
      <div>
        <Button size="sm" variant="outline" disabled={!text.trim() || preview.isLoading} onClick={run}>
          {preview.isLoading ? <Spinner className="size-4" /> : localize('com_clipwizard_tts_text_run')}
        </Button>
      </div>
      {failed ? (
        <p className="text-text-secondary text-xs" role="alert">
          {localize('com_clipwizard_tts_text_failed')}
        </p>
      ) : null}
      {result ? (
        <div className="flex flex-col gap-1">
          <p className="text-sm" dir="auto" data-testid="clipwizard-tts-text-result">
            {result.text}
          </p>
          <p className="text-text-secondary text-xs">
            {result.changes.length === 0
              ? localize('com_clipwizard_tts_text_unchanged')
              : localize('com_clipwizard_tts_text_changes', { 0: String(result.changes.length) })}
          </p>
        </div>
      ) : null}
    </div>
  );
}
