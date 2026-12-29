import { logger } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from './errors';

/**
 * Check if email configuration is set
 * @returns Returns `true` if either Mailgun or SMTP is properly configured
 */
export function checkEmailConfig(): boolean {
  const hasMailgunConfig =
    !!process.env.MAILGUN_API_KEY && !!process.env.MAILGUN_DOMAIN && !!process.env.EMAIL_FROM;

  const hasSMTPConfig =
    (!!process.env.EMAIL_SERVICE || !!process.env.EMAIL_HOST) && !!process.env.EMAIL_FROM;

  if (hasSMTPConfig) {
    const hasUsername = !!process.env.EMAIL_USERNAME;
    const hasPassword = !!process.env.EMAIL_PASSWORD;
    if (hasUsername !== hasPassword) {
      logger.warn(
        '[checkEmailConfig] EMAIL_USERNAME and EMAIL_PASSWORD must both be set for authenticated SMTP, or both omitted for unauthenticated SMTP.',
      );
    }
  }

  return hasMailgunConfig || hasSMTPConfig;
}

/** Keep display names on one line without parsing punctuation as mailbox syntax. */
function smtpName(name?: string): string | undefined {
  return name?.replace(/[\r\n]+/g, ' ');
}

type Mailbox = { name?: string; address: string };

/** Parse only the configured sender. Display names are data, never mailbox syntax. */
export function smtpAddresses(
  parse: (value?: string) => { address?: string; name: string }[],
  from: Mailbox,
  to: Mailbox,
): { from: Mailbox; to: Mailbox; envelope: { from: string; to: string } } {
  const mailboxes = parse(from.address);
  const [sender] = mailboxes;
  if (mailboxes.length !== 1 || !sender?.address) {
    throw Object.assign(new Error('Invalid SMTP sender'), { code: 'EENVELOPE' });
  }
  return {
    from: { name: smtpName(from.name || sender.name), address: sender.address },
    to: { name: smtpName(to.name), address: to.address },
    envelope: { from: sender.address, to: to.address },
  };
}

/** Provider failures may echo recovery credentials, so only bounded metadata leaves the mailer. */
export function handleEmailError(error: unknown, throwError: boolean): Error {
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'ETLS') {
      logger.error(
        '[sendEmail] ETLS: SMTP could not start TLS. Check that the server supports STARTTLS and has a valid certificate.',
      );
    } else if (error.code === 'ESOCKET' && 'command' in error && error.command === 'CONN') {
      logger.error(
        '[sendEmail] ESOCKET: SMTP connection failed. Check the server, port, TLS settings and certificate.',
      );
    } else if (error.code === 'EENVELOPE' && 'responseCode' in error) {
      logger.error(
        '[sendEmail] EENVELOPE: The SMTP server refused the message. Check the sender, recipient and relay permissions.',
      );
    } else if (error.code === 'EENVELOPE') {
      logger.error(
        '[sendEmail] EENVELOPE: Check the sender and recipient. Put only the email address in EMAIL_FROM and the display name in EMAIL_FROM_NAME.',
      );
    }
  }
  const metadata = getSafeErrorMetadata(error);
  const safeError = Object.assign(new Error('Email delivery failed'), metadata);
  if (throwError) {
    throw safeError;
  }
  logger.error('[sendEmail]', metadata);
  return safeError;
}
