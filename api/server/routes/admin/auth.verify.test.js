const express = require('express');
const request = require('supertest');

jest.mock('passport', () => ({
  authenticate: jest.fn(() => (req, res, next) => next()),
  _strategy: jest.fn(),
}));

jest.mock('openid-client', () => ({}));

jest.mock('~/server/controllers/auth/LoginController', () => ({
  loginController: jest.fn(),
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: jest.fn(),
  requireCapability: jest.fn(() => (req, res, next) => next()),
}));

jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler: jest.fn(() => (req, res) => res.status(200).end()),
}));

jest.mock('~/models', () => ({}));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/Config/ldap', () => ({ getLdapConfig: jest.fn() }));
jest.mock('~/cache/getLogStores', () => jest.fn(() => ({})));
jest.mock('~/strategies', () => ({ getOpenIdConfig: jest.fn() }));
jest.mock('~/strategies/samlStrategy', () => ({
  adminSamlRelay: { start: (req, res, next) => next(), verify: () => (req, res, next) => next() },
}));

jest.mock('~/server/middleware', () => {
  const pass = (req, res, next) => next();
  return {
    logHeaders: pass,
    requireSameOrigin: pass,
    loginLimiter: pass,
    loginRangeLimiter: pass,
    adminRefreshLimiter: pass,
    checkBan: pass,
    validateEmailLogin: pass,
    requireLocalAuth: pass,
    requireLdapAuth: pass,
    checkDomainAllowed: pass,
    requireJwtAuth: (req, res, next) => {
      req.user = {
        _id: 'user-id',
        email: 'admin@example.com',
        name: 'Admin',
        username: 'admin',
        role: 'ADMIN',
        provider: 'openid',
        openidId: 'subject',
        idOnTheSource: 'directory-id',
        federatedTokens: { access_token: 'access', refresh_token: 'refresh' },
      };
      next();
    },
  };
});

const router = require('./auth');

describe('GET /api/admin/verify', () => {
  it('answers with the fields of the admin sign-in exchange and nothing else', async () => {
    const res = await request(express().use('/api/admin', router)).get('/api/admin/verify');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: {
        _id: 'user-id',
        id: 'user-id',
        email: 'admin@example.com',
        name: 'Admin',
        username: 'admin',
        role: 'ADMIN',
        provider: 'openid',
        openidId: 'subject',
      },
    });
  });
});
