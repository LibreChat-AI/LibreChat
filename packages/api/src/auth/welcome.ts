import { logger } from '@librechat/data-schemas';
import { checkEmailConfig } from '~/utils';

export interface WelcomeEmailUser {
  email?: string | null;
  name?: string | null;
  username?: string | null;
}

export interface WelcomeEmailMessage {
  email: string;
  subject: string;
  template: string;
  throwError: boolean;
  payload: {
    appName: string;
    name: string;
    loginLink: string;
    year: number;
  };
}

export type WelcomeEmailSender = (message: WelcomeEmailMessage) => Promise<unknown>;

export interface SendWelcomeEmailParams {
  user: WelcomeEmailUser | null | undefined;
  /** `registration` from the app config; the email goes out only when `welcomeEmail` is `true`. */
  registration?: { welcomeEmail?: boolean } | null;
  appName: string;
  clientUrl: string;
  sendEmail: WelcomeEmailSender;
}

export const WELCOME_EMAIL_TEMPLATE = 'welcome.handlebars';

/**
 * Emails a new account its welcome message once the account is usable (email verified, or created
 * through a social provider). A mail failure is logged and reported as `false`, never thrown, so it
 * cannot undo the sign-up or verification that triggered it.
 */
export async function sendWelcomeEmail({
  user,
  registration,
  appName,
  clientUrl,
  sendEmail,
}: SendWelcomeEmailParams): Promise<boolean> {
  if (registration?.welcomeEmail !== true || !user?.email || !checkEmailConfig()) {
    return false;
  }

  const email = user.email.toLowerCase();
  try {
    await sendEmail({
      email,
      subject: `Welcome to ${appName}`,
      template: WELCOME_EMAIL_TEMPLATE,
      throwError: true,
      payload: {
        appName,
        name: user.name || user.username || email,
        loginLink: `${clientUrl ?? ''}/login`,
        year: new Date().getFullYear(),
      },
    });
    logger.info(`[sendWelcomeEmail] Welcome email sent. [Email: ${email}]`);
    return true;
  } catch (error) {
    logger.error(`[sendWelcomeEmail] Welcome email failed. [Email: ${email}]`, error);
    return false;
  }
}
