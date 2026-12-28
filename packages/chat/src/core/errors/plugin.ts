import { ErrorTypes } from 'librechat-data-provider';

/** Why a plugin kept a message from being sent. */
export interface PluginRefusal {
  plugin: string;
  /** The check itself failed, so nobody has judged the message. */
  failed: boolean;
  /** The plugin's own words. */
  reason?: string;
  /** The person may send the message without this check. */
  canSend: boolean;
  /** The check ran out of its time. */
  slow?: boolean;
}

/** Reads the server's answer to a message a plugin did not let through; `null` for any other. */
export function readPluginRefusal(data: unknown): PluginRefusal | null {
  if (data == null || typeof data !== 'object' || !('code' in data) || !('plugin' in data)) {
    return null;
  }
  const { code, plugin } = data;
  const failed = code === ErrorTypes.PLUGIN_CHECK_FAILED;
  if (typeof plugin !== 'string' || (!failed && code !== ErrorTypes.PLUGIN_REFUSED)) {
    return null;
  }
  const reason = 'reason' in data && typeof data.reason === 'string' ? data.reason : '';
  return {
    plugin,
    failed,
    ...(reason !== '' && { reason }),
    canSend: failed && 'canSend' in data && data.canSend === true,
    ...(failed && 'slow' in data && data.slow === true && { slow: true }),
  };
}

/** The same for a failed request, whose answer sits in `response.data`. */
export function readPluginRefusalError(error: unknown): PluginRefusal | null {
  if (error == null || typeof error !== 'object' || !('response' in error)) {
    return null;
  }
  const { response } = error;
  return response != null && typeof response === 'object' && 'data' in response
    ? readPluginRefusal(response.data)
    : null;
}
