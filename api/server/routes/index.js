const accessPermissions = require('./accessPermissions');
const categories = require('./categories');
const adminAuth = require('./admin/auth');
const adminConfig = require('./admin/config');
const adminCodeEnvironments = require('./admin/code');
const codeEnvironments = require('./code-environments');
const adminLangfuse = require('./admin/langfuse');
const adminGrants = require('./admin/grants');
const adminGroups = require('./admin/groups');
const adminRoles = require('./admin/roles');
const adminProjects = require('./admin/projects');
const adminSkills = require('./admin/skills');
const adminUsers = require('./admin/users');
const adminAuditLog = require('./admin/audit');
const adminUsage = require('./admin/usage');
const adminEvents = require('./admin/events');
const endpoints = require('./endpoints');
const staticRoute = require('./static');
const messages = require('./messages');
const memories = require('./memories');
const presets = require('./presets');
const projects = require('./projects');
const marketplace = require('./marketplace');
const prompts = require('./prompts');
const schedules = require('./schedules');
const events = require('./events');
const ingress = require('./ingress');
const skills = require('./skills');
const exhibits = require('./exhibits');
const agentPlugins = require('./agent-plugins');
const artifactShare = require('./artifactShare');
const balance = require('./balance');
const actions = require('./actions');
const apiKeys = require('./apiKeys');
const banner = require('./banner');
const openapi = require('./openapi');
const search = require('./search');
const models = require('./models');
const convos = require('./convos');
const pullRequests = require('./pullRequests');
const backgroundSignIn = require('./backgroundSignIn');
const integrations = require('./integrations');
const traces = require('./traces');
const config = require('./config');
const agents = require('./agents');
const channels = require('./channels');
const roles = require('./roles');
const oauth = require('./oauth');
const files = require('./files');
const share = require('./share');
const tags = require('./tags');
const auth = require('./auth');
const keys = require('./keys');
const user = require('./user');
const mcp = require('./mcp');
const rum = require('./rum');
const insights = require('./insights');

module.exports = {
  pullRequests,
  backgroundSignIn,
  integrations,
  insights,
  rum,
  mcp,
  auth,
  adminAuth,
  adminConfig,
  adminCodeEnvironments,
  codeEnvironments,
  adminLangfuse,
  adminGrants,
  adminGroups,
  adminRoles,
  adminProjects,
  adminSkills,
  adminUsers,
  adminAuditLog,
  adminUsage,
  adminEvents,
  keys,
  apiKeys,
  user,
  tags,
  roles,
  oauth,
  files,
  share,
  banner,
  openapi,
  agents,
  channels,
  convos,
  traces,
  search,
  config,
  models,
  prompts,
  projects,
  marketplace,
  schedules,
  events,
  ingress,
  skills,
  exhibits,
  agentPlugins,
  artifactShare,
  actions,
  presets,
  balance,
  messages,
  memories,
  endpoints,
  categories,
  staticRoute,
  accessPermissions,
};
