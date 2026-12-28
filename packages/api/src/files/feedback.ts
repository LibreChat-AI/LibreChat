import { ImageDelivery } from 'librechat-data-provider';
import { isMcpImageToolName } from './watermark';

/** Safe feedback for an executed tool whose attachment could not reach the user. */
export function imageSaveFailure(partial = false): string {
  const prefix = partial ? ImageDelivery.partial : ImageDelivery.failed;
  const message = partial
    ? 'Partial save\nSome images could not be saved or shown'
    : 'Not saved\nNo image was shown';
  return prefix + message + '. The tool already ran. Do not retry it automatically.';
}

/** A blank line separates the host notice (including any saved IDs) from
 * the MCP result already admitted by the tool output filter. */
export function withImageNotice(notice: string, name: string, content: unknown): string {
  if (!isMcpImageToolName(name)) return notice;
  let text = typeof content === 'string' ? content : '';
  if (Array.isArray(content)) {
    text = content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  return text ? notice + '\n\n' + text : notice;
}
