import { toHost } from '../host';

describe('toHost', () => {
  it.each([
    ['api.example.com', 'api.example.com'],
    [' API.Example.com ', 'api.example.com'],
    ['https://api.example.com/v1/orders?page=2', 'api.example.com'],
    ['api.example.com/v1', 'api.example.com'],
  ])('reads the host of %p', (text, host) => {
    expect(toHost(text)).toBe(host);
  });

  it.each([
    '',
    'localhost',
    'intranet',
    '*.example.com',
    'api.example.com:8443',
    'https://api.example.com:8443/v1',
    '192.168.1.10',
    'a_b.example.com',
    '-a.example.com',
    'app.localhost',
    'https://',
  ])('allows nothing for %p', (text) => {
    expect(toHost(text)).toBeNull();
  });
});
