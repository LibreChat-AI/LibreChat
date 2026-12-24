const { createResumeMarker, createResumeSettler, subscriptionSubject } = require('@librechat/api');
const agentKeyRuns = require('~/server/services/Agents/keyRuns');

// Thin wiring over the TypeScript implementation in packages/api: hands how a resumed turn of
// a triggered run ended to the subject that records the run, found again from the saved job.
// A schedule's resumed runs are settled by the resume route as before. `resumed` tells the
// same subject that the owner's answer resumed the run, before its turn runs.
const subjects = [subscriptionSubject(() => require('./subject')), agentKeyRuns.subject];
module.exports = createResumeSettler(subjects);
module.exports.resumed = createResumeMarker(subjects);
