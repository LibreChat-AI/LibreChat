import fs from 'fs';
import path from 'path';
import handlebars from 'handlebars';
import type { WelcomeEmailMessage } from './welcome';
import { sendWelcomeEmail, WELCOME_EMAIL_TEMPLATE } from './welcome';

const emailsDir = path.resolve(__dirname, '../../../../api/server/utils/emails');
const savedEnv = { ...process.env };

const user = { email: 'Asha@Example.com', name: 'Asha', username: 'asha' };
const base = {
  user,
  registration: { welcomeEmail: true },
  appName: 'TSPI Digital Twin',
  clientUrl: 'https://chat.example.com',
};

beforeEach(() => {
  process.env = { ...savedEnv, EMAIL_HOST: 'smtp.example.com', EMAIL_FROM: 'noreply@example.com' };
  delete process.env.EMAIL_SERVICE;
  delete process.env.EMAIL_USERNAME;
  delete process.env.EMAIL_PASSWORD;
  delete process.env.MAILGUN_API_KEY;
  delete process.env.MAILGUN_DOMAIN;
});

afterAll(() => {
  process.env = savedEnv;
});

describe('sendWelcomeEmail', () => {
  it('sends the welcome template with a sign-in link to the lower-cased address', async () => {
    const sent: WelcomeEmailMessage[] = [];
    const sendEmail = jest.fn(async (message: WelcomeEmailMessage) => {
      sent.push(message);
    });

    await expect(sendWelcomeEmail({ ...base, sendEmail })).resolves.toBe(true);

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sent[0]).toMatchObject({
      email: 'asha@example.com',
      subject: 'Welcome to TSPI Digital Twin',
      template: WELCOME_EMAIL_TEMPLATE,
      payload: {
        appName: 'TSPI Digital Twin',
        name: 'Asha',
        loginLink: 'https://chat.example.com/login',
      },
    });
  });

  it('does nothing unless registration.welcomeEmail is true', async () => {
    const sendEmail = jest.fn();
    await expect(sendWelcomeEmail({ ...base, registration: {}, sendEmail })).resolves.toBe(false);
    await expect(sendWelcomeEmail({ ...base, registration: null, sendEmail })).resolves.toBe(false);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('does nothing when no email service is configured', async () => {
    delete process.env.EMAIL_HOST;
    const sendEmail = jest.fn();
    await expect(sendWelcomeEmail({ ...base, sendEmail })).resolves.toBe(false);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('does nothing for a user without an email address', async () => {
    const sendEmail = jest.fn();
    await expect(sendWelcomeEmail({ ...base, user: { name: 'x' }, sendEmail })).resolves.toBe(
      false,
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('reports a mail failure as false instead of throwing', async () => {
    const sendEmail = jest.fn().mockRejectedValue(new Error('SMTP down'));
    await expect(sendWelcomeEmail({ ...base, sendEmail })).resolves.toBe(false);
  });

  it('fills every placeholder in the welcome template', async () => {
    const sent: WelcomeEmailMessage[] = [];
    await sendWelcomeEmail({
      ...base,
      sendEmail: async (message) => {
        sent.push(message);
      },
    });
    const source = fs.readFileSync(path.join(emailsDir, WELCOME_EMAIL_TEMPLATE), 'utf8');
    const used = new Set([...source.matchAll(/{{\s*(\w+)\s*}}/g)].map((m) => m[1]));
    expect([...used].filter((key) => !(key in sent[0].payload))).toEqual([]);
    const html = handlebars.compile(source)(sent[0].payload);
    expect(html).toContain('https://chat.example.com/login');
    expect(html).toContain('Hello Asha,');
  });
});
