const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { CacheKeys } = require('librechat-data-provider');
const {
  setOAuthSession,
  setOAuthCsrfCookie,
  createActionSignInCallback,
  ACTION_SIGN_IN_COOKIE_PATH,
} = require('@librechat/api');
const { findToken, updateToken, createToken } = require('~/models');
const { requireJwtAuth } = require('~/server/middleware');
const { getActionFlowStateManager } = require('~/config');
const { getLogStores } = require('~/cache');

const router = express.Router();

/**
 * Sets a CSRF cookie binding the action OAuth flow to the current browser session.
 * Must be called before the user opens the IdP authorization URL.
 *
 * @route POST /actions/:action_id/oauth/bind
 */
router.post('/:action_id/oauth/bind', requireJwtAuth, setOAuthSession, async (req, res) => {
  try {
    const { action_id } = req.params;
    const user = req.user;
    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }
    const flowId = `${user.id}:${action_id}`;
    setOAuthCsrfCookie(res, flowId, ACTION_SIGN_IN_COOKIE_PATH);
    res.json({ success: true });
  } catch (error) {
    logger.error('[Action OAuth] Failed to set CSRF binding cookie', error);
    res.status(500).json({ error: 'Failed to bind OAuth flow' });
  }
});

/** @route GET /actions/:action_id/oauth/callback */
router.get(
  '/:action_id/oauth/callback',
  createActionSignInCallback({
    getFlows: () => getActionFlowStateManager(getLogStores(CacheKeys.FLOWS)),
    tokens: { findToken, updateToken, createToken },
    env: process.env,
  }),
);

module.exports = router;
