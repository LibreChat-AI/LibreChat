const net = require('node:net');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const wellKnown = require('nodemailer/lib/well-known');
const { logger } = require('@librechat/data-schemas');
const sendEmail = require('../sendEmail');

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), error: jest.fn() },
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('../../../../packages/api/src/utils/email'),
  isEnabled: () => false,
  readFileAsString: async () => ({ content: 'Hello' }),
}));

const env = process.env;
const message = {
  email: 'user@example.test',
  subject: 'Test',
  template: 'test.handlebars',
  payload: { name: 'Sam "Ace"\nLee' },
};

let server;
let lines;

beforeEach(async () => {
  lines = [];
  server = net.createServer((socket) => {
    socket.write('220 localhost\r\n');
    let data = false;
    createInterface({ input: socket }).on('line', (line) => {
      if (data && line !== '.') {
        lines.push(line);
        return;
      }
      const command = line.split(' ')[0];
      lines.push(command === 'AUTH' ? 'AUTH' : line);
      data = command === 'DATA';
      const responses = {
        EHLO: '250-localhost\r\n250 AUTH PLAIN',
        STARTTLS: '502 STARTTLS unavailable',
        AUTH: '235 OK',
        DATA: '354 Send message',
      };
      socket.write((responses[command] || '250 OK') + '\r\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.env = {
    EMAIL_HOST: '127.0.0.1',
    EMAIL_PORT: String(server.address().port),
    EMAIL_FROM: 'Sender <sender@example.test>',
    EMAIL_USERNAME: 'demo',
    EMAIL_PASSWORD: 'fake-password',
    APP_TITLE: 'Test',
  };
});

afterEach(async () => {
  process.env = env;
  await new Promise((resolve) => server.close(resolve));
});

it('refuses a service connection before login when STARTTLS is unavailable', async () => {
  process.env.EMAIL_SERVICE = 'SendGrid';
  const preset = wellKnown('SendGrid');
  const original = { ...preset };
  try {
    Object.assign(preset, { host: '127.0.0.1', port: server.address().port });
    await expect(sendEmail(message)).rejects.toThrow('Email delivery failed');
    expect(lines).toContain('STARTTLS');
    expect(lines).not.toContain('AUTH');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('ETLS'));
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(process.env.EMAIL_PASSWORD);
  } finally {
    Object.assign(preset, original);
  }
});

it('delivers through a host relay with the configured sender and a quoted recipient name', async () => {
  await sendEmail(message);
  expect(lines).toEqual(
    expect.arrayContaining([
      'AUTH',
      'MAIL FROM:<sender@example.test>',
      'RCPT TO:<user@example.test>',
      'From: Test <sender@example.test>',
      'To: "Sam \\"Ace\\" Lee" <user@example.test>',
    ]),
  );
});

it('reports malformed senders to admins without exposing the configured value', async () => {
  process.env.EMAIL_FROM = 'sender@example.test fake-password';
  await expect(sendEmail(message)).rejects.toThrow('Email delivery failed');
  expect(logger.error).toHaveBeenCalledWith(
    expect.stringMatching(/EENVELOPE.*EMAIL_FROM.*EMAIL_FROM_NAME/),
  );
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain(process.env.EMAIL_PASSWORD);
  expect(lines).toEqual([]);
});
