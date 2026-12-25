/**
 * Agents for clients of the A2A protocol, version 1 (JSON-RPC).
 *
 *   GET  /api/agents/a2a/v1/:agentId/agent-card.json
 *   POST /api/agents/a2a/v1/:agentId
 *
 * @see https://a2a-protocol.org
 */
const express = require('express');
const a2a = require('~/server/services/A2A');
const { preAuthTenantMiddleware, requireAgentKeyAuth } = require('./middleware');
const { admitRun, callerAccess } = require('./run');

const router = express.Router();

router.use(a2a.gate);
router.use(preAuthTenantMiddleware);
router.use(a2a.signIn(requireAgentKeyAuth));
router.use(callerAccess);
router.get('/:agentId/agent-card.json', a2a.access, a2a.card);
router.post('/:agentId', a2a.access, a2a.read, ...admitRun(a2a.start), a2a.reply);
router.use(a2a.missing);
router.use(a2a.fail);

module.exports = router;
