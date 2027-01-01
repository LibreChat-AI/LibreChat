import { logger } from '@librechat/data-schemas';
import type { UserDocumentId } from './verification';
import type { MailWork } from './mail';

export const VERIFICATION_REQUEST_MESSAGE: string =
  'Please check your email to verify your email address.';

interface Recipient {
  _id: UserDocumentId;
  email: string;
  name?: string;
}

interface Dependencies<User extends Recipient> {
  mails: Pick<MailWork, 'answer'>;
  find: (email: string) => Promise<User | null>;
  deleteTokens: (user: User) => Promise<unknown>;
  send: (user: User) => Promise<unknown>;
}

type Request = { body?: { email?: string } };

/** Sends a new confirmation link if the address belongs to an account. */
export function createVerificationResend<User extends Recipient>({
  mails,
  find,
  deleteTokens,
  send,
}: Dependencies<User>): (req: Request) => Promise<{ status: 200; message: string }> {
  const resend = async (email?: string) => {
    const user = email ? await find(email) : null;
    if (!user) {
      logger.warn('[resendVerificationEmail] [No user found]');
      return;
    }
    await deleteTokens(user);
    await send(user);
  };

  return (req) =>
    mails.answer(
      { status: 200, message: VERIFICATION_REQUEST_MESSAGE },
      () => resend(req.body?.email),
      '[resendVerificationEmail] Error resending verification email:',
    );
}
