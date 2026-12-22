const {
  resolveUploadAgent: resolveAgent,
  resolveUploadEndpoint: resolveEndpoint,
  resolveEffectiveToolResource: resolveToolResource,
} = require('@librechat/api');
const { checkCapability } = require('~/server/services/Config');
const db = require('~/models');

/* Wiring only: binds this workspace's agent model and gates to the upload routing implemented in
 * packages/api. */
const resolveUploadAgent = (req, agent_id) => resolveAgent(req, agent_id, db.getAgent);

const resolveUploadEndpoint = ({ endpoint, agent_id, req }) =>
  resolveEndpoint({ req, metadata: { endpoint, agent_id }, getAgent: db.getAgent });

const resolveEffectiveToolResource = ({ req, metadata }) =>
  resolveToolResource({
    req,
    metadata,
    getAgent: db.getAgent,
    checkCapability,
    getRoleByName: db.getRoleByName,
  });

module.exports = {
  resolveUploadAgent,
  resolveUploadEndpoint,
  resolveEffectiveToolResource,
};
