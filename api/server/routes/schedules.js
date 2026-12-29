const express = require('express');
const { Permissions, PermissionTypes } = require('librechat-data-provider');
const {
  isEnabled,
  generateCheckAccess,
  createSchedulesHandlers,
  createFixedPauseHandler,
  createOwnerTextFactory,
  createFixedStopHandlers,
  createFixedStreamHandler,
  GenerationJobManager,
  rejectClusteredScheduleWrites,
} = require('@librechat/api');
const { protectChatReplayTelemetry } = require('@librechat/api/telemetry');
const { requireJwtAuth, configMiddleware, messageIpLimiter } = require('~/server/middleware');
const {
  wakeSchedules,
  fireScheduleNow,
  deleteScheduleForOwner,
} = require('~/server/services/Schedules');
const { scheduleWrites } = require('~/server/services/Schedules/write');
const canAccessFixedPause = require('~/server/services/Schedules/pause');
const methods = require('~/models');

const { getRoleByName } = methods;
const getOwnerText = createOwnerTextFactory('schedules', methods);

const router = express.Router();
router.use(requireJwtAuth, rejectClusteredScheduleWrites);
router.use(configMiddleware);

const checkSchedulesAccess = generateCheckAccess({
  permissionType: PermissionTypes.SCHEDULES,
  permissions: [Permissions.USE],
  getRoleByName,
});
const checkSchedulesCreate = generateCheckAccess({
  permissionType: PermissionTypes.SCHEDULES,
  permissions: [Permissions.USE, Permissions.CREATE],
  getRoleByName,
});

const handlers = createSchedulesHandlers({
  ...scheduleWrites,
  fireNow: fireScheduleNow,
  wake: wakeSchedules,
  listAwayDeliveries: methods.listAwayAgentTriggerDeliveries,
  // Quiesce-then-erase delete: stops new claims, settles provably job-less runs
  // synchronously, aborts live ones, and reports honestly (see ScheduleDeleteResult);
  // a delivered abort erases on the generation's own outcome write, in any topology.
  deleteSchedule: deleteScheduleForOwner,
  renew: (identity, choice, revision, options) =>
    require('~/server/services/Schedules/consent').consent.service.renew(
      identity,
      choice,
      revision,
      options,
    ),
});

const consentHost = require('~/server/services/Schedules/consent').consent;

/** Before the `/:id` routes: what the owner could allow a schedule of an agent not yet created. */
router.post('/mcp-consent/offer', checkSchedulesCreate, consentHost.handlers.draft);
router.get('/:id/mcp-consent', checkSchedulesAccess, consentHost.handlers.get);
router.post('/:id/mcp-consent', checkSchedulesCreate, consentHost.handlers.confirm);
router.delete('/:id/mcp-consent', checkSchedulesCreate, consentHost.handlers.revoke);

router.get('/', checkSchedulesAccess, handlers.listSchedules);
router.get('/runs', checkSchedulesAccess, handlers.listRunHistory);
router.get(
  '/runs/:runId/pause',
  checkSchedulesAccess,
  createFixedPauseHandler({
    getOwnerText,
    canAccess: canAccessFixedPause,
    registry: methods,
    jobs: GenerationJobManager,
  }),
);
router.get(
  '/runs/:runId/stream',
  checkSchedulesAccess,
  protectChatReplayTelemetry,
  createFixedStreamHandler({
    getOwnerText,
    registry: methods,
    jobs: GenerationJobManager,
    canAccess: canAccessFixedPause,
    reattach: { find: methods.findFixedScheduleOccurrence, canAccess: canAccessFixedPause },
    loadKeepalive: require('~/server/middleware').loadStreamKeepaliveMs,
    getProtocol: require('~/server/controllers/agents/protocol')
      .negotiateExistingGenerationProtocol,
  }),
);
const fixedStop = createFixedStopHandlers({
  getKey: () => process.env.CREDS_KEY,
  canAccess: canAccessFixedPause,
  registry: methods,
  jobs: GenerationJobManager,
  stop: require('~/server/services/Agents/stop'),
});
router.get('/runs/:runId/stop', checkSchedulesAccess, fixedStop.issue);
router.post('/runs/:runId/stop', checkSchedulesAccess, fixedStop.stop);
router.get('/:id', checkSchedulesAccess, handlers.getSchedule);
router.post('/', checkSchedulesCreate, handlers.createSchedule);
router.patch('/:id', checkSchedulesCreate, handlers.updateSchedule);
router.delete('/:id', checkSchedulesCreate, handlers.deleteSchedule);
router.post('/:id/wait', checkSchedulesCreate, handlers.decideWait);
// Run-now mutates runtime state; gate it on CREATE like the UI does (not USE).
// This is also where LIMIT_MESSAGE_IP has to apply to a manual run: the fire itself is a
// loopback POST carrying the server's address, so limiting by IP there would pool every
// user into one bucket. Here the initiating client's address is still on the request.
// The USER limiter is NOT duplicated here; the fire token carries the authenticated id,
// so the chat router applies it to the loopback exactly once.
router.post(
  '/:id/run',
  ...(isEnabled(process.env.LIMIT_MESSAGE_IP) ? [messageIpLimiter] : []),
  checkSchedulesCreate,
  handlers.runScheduleNow,
);

module.exports = router;
