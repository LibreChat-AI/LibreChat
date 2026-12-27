const os = require('node:os');
const path = require('node:path');

const DEFAULT_MCP_STATE_FILENAME = 'librechat-e2e-mcp-tool-state.json';
const DEFAULT_APPROVAL_AUDIT_DIRNAME = 'librechat-e2e-approval-audit';

function getMcpStatePath() {
  return process.env.E2E_MCP_STATE_PATH || path.join(os.tmpdir(), DEFAULT_MCP_STATE_FILENAME);
}

function getApprovalAuditDir() {
  return (
    process.env.E2E_APPROVAL_AUDIT_DIR || path.join(os.tmpdir(), DEFAULT_APPROVAL_AUDIT_DIRNAME)
  );
}

function getApprovalAuditPath(value) {
  return path.join(getApprovalAuditDir(), Buffer.from(value).toString('base64url'));
}

module.exports = {
  DEFAULT_APPROVAL_AUDIT_DIRNAME,
  DEFAULT_MCP_STATE_FILENAME,
  getApprovalAuditDir,
  getApprovalAuditPath,
  getMcpStatePath,
};
