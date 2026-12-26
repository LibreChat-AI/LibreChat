import { logger } from '@librechat/data-schemas';

/** Keeps the process alive only for errors known not to matter to the other requests it serves. */
function createExceptionListener(keepRunning: boolean): (err: Error) => void {
  let searchReported = false;
  return (err) => {
    if (!err.message.includes('fetch failed')) {
      logger.error('There was an uncaught error:', err);
    }

    if (err.message && err.message?.toLowerCase()?.includes('abort')) {
      logger.warn('There was an uncatchable abort error.');
      return;
    }

    if (err.message.includes('GoogleGenerativeAI')) {
      logger.warn(
        '\n\n`GoogleGenerativeAI` errors cannot be caught due to an upstream issue, see: https://github.com/google-gemini/generative-ai-js/issues/303',
      );
      return;
    }

    if (err.message.includes('fetch failed')) {
      if (!searchReported) {
        logger.warn('Meilisearch error, search will be disabled');
        searchReported = true;
      }

      return;
    }

    if (err.message.includes('OpenAIError') || err.message.includes('ChatCompletionMessage')) {
      logger.error(
        '\n\nAn Uncaught `OpenAIError` error may be due to your reverse-proxy setup or stream configuration, or a bug in the `openai` node package.',
      );
      return;
    }

    if (err.stack && err.stack.includes('@librechat/agents')) {
      logger.error(
        '\n\nAn error occurred in the agents system. The error has been logged and the app will continue running.',
        {
          message: err.message,
          stack: err.stack,
        },
      );
      return;
    }

    if (keepRunning) {
      logger.error('Unhandled error encountered. The app will continue running.', {
        name: err?.name,
        message: err?.message,
        stack: err?.stack,
      });
      return;
    }

    process.exit(1);
  };
}

/**
 * Node 15+ terminates the process by default when a promise rejection is
 * unhandled. MCP OAuth reconnect storms and streamable-HTTP transport resets
 * can produce transient fire-and-forget rejections (ECONNRESET, token refresh
 * races) that are recoverable — the server should log and keep serving other
 * requests rather than silently crash under load.
 *
 * Non-Error reasons are forwarded as-is so structured payloads (e.g.
 * `{ code: "ECONNRESET", errno: -104 }`) survive instead of being collapsed to
 * "[object Object]" by `String()`.
 */
function onUnhandledRejection(reason: unknown): void {
  if (reason instanceof Error) {
    logger.error('Unhandled promise rejection. The app will continue running.', {
      name: reason.name,
      message: reason.message,
      stack: reason.stack,
      cause: reason.cause,
    });
    return;
  }
  logger.error('Unhandled promise rejection. The app will continue running.', { reason });
}

/**
 * Stops one failed request or run from ending all the others in its process. `keepRunning` also
 * survives errors of unknown origin (`CONTINUE_ON_UNCAUGHT_EXCEPTION`).
 */
export function handleUncaughtErrors({ keepRunning }: { keepRunning: boolean }): void {
  process.on('uncaughtException', createExceptionListener(keepRunning));
  process.on('unhandledRejection', onUnhandledRejection);
}
