const {
  resolveUploadAgent: resolveAgent,
  resolveUploadEndpoint: resolveEndpoint,
  resolveEffectiveToolResource: resolveToolResource,
} = require('@librechat/api');
const db = require('~/models');

/* Wiring only: binds this workspace's agent model and gates to the upload routing implemented in
 * packages/api. `Config` is loaded lazily so routes that only mount non-upload handlers do not
 * pull the cache graph at module load time. */
const resolveUploadAgent = (req, agent_id) => resolveAgent(req, agent_id, db.getAgent);

const resolveUploadEndpoint = ({ endpoint, agent_id, req }) =>
  resolveEndpoint({ req, metadata: { endpoint, agent_id }, getAgent: db.getAgent });

const resolveEffectiveToolResource = ({ req, metadata }) =>
  resolveToolResource({
    req,
    metadata,
    getAgent: db.getAgent,
    checkCapability: (request, capability) =>
      require('~/server/services/Config').checkCapability(request, capability),
    getRoleByName: db.getRoleByName,
  });

module.exports = {
  resolveUploadAgent,
  resolveUploadEndpoint,
  resolveEffectiveToolResource,
};
