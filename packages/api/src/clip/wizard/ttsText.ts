import { clipWizardTextPreviewRequestSchema } from 'librechat-data-provider';
import type { TClipWizardTextPreviewResponse } from 'librechat-data-provider';
import type { ClipWizardDeps, WizardReply, WizardErrorBody } from './types';
import type { ServerRequest } from '~/types';
import { optimizePersianText } from '../tts/optimize';
import { openWizard } from './access';
import { fail } from './types';

/**
 * Shows what the pronunciation optimization changes in a text. Nothing is spoken, charged or
 * stored, and the text is not logged.
 */
export async function previewTtsText(
  req: ServerRequest,
  deps: Pick<ClipWizardDeps, 'findBalanceByUser'>,
): Promise<WizardReply<TClipWizardTextPreviewResponse | WizardErrorBody>> {
  const gate = await openWizard(req, deps);
  if (!gate.ok) {
    return gate.reply;
  }
  const body = clipWizardTextPreviewRequestSchema.safeParse(req.body);
  if (!body.success) {
    return fail('invalid_request');
  }
  const { original, text, changes } = optimizePersianText(body.data.text);
  return { status: 200, body: { original, text, changes } };
}
