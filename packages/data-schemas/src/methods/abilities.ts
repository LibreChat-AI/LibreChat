import {
  AgentCapabilities,
  Constants,
  SkillsScope,
  Tools,
  actionDelimiter,
} from 'librechat-data-provider';
import type { AgentAbility } from 'librechat-data-provider';

const array = (path: string) => ({ $cond: [{ $isArray: path }, path, []] });
const present = (path: string) => ({ $gt: [{ $size: array(path) }, 0] });
const action = { $indexOfBytes: ['$$tool', actionDelimiter] };
const server = { $indexOfBytes: ['$$tool', Constants.mcp_delimiter] };

// Raw keys stay in the database.
const toolKind = {
  $switch: {
    branches: [
      { case: { $in: ['$$tool', [Tools.execute_code, Tools.code_interpreter]] }, then: 'code' },
      { case: { $eq: ['$$tool', Tools.file_search] }, then: 'files' },
      { case: { $eq: ['$$tool', Tools.web_search] }, then: 'web' },
      { case: { $eq: ['$$tool', AgentCapabilities.artifact_tools] }, then: 'artifacts' },
      { case: { $gt: [action, server] }, then: 'actions' },
      {
        case: {
          $or: [
            { $gte: [server, 0] },
            { $eq: [{ $indexOfBytes: ['$$tool', Constants.mcp_prefix] }, 0] },
          ],
        },
        then: 'servers',
      },
    ],
    default: 'tools',
  },
};

// Like isHandoffEdge, an untyped, unconditional one-to-many edge is direct.
const count = (path: string) => ({ $cond: [{ $isArray: path }, { $size: path }, 1] });
const handoffs = {
  $anyElementTrue: [
    {
      $map: {
        input: array('$edges'),
        as: 'edge',
        in: {
          $and: [
            { $ne: ['$$edge.edgeType', 'direct'] },
            {
              $or: [
                { $ne: [{ $ifNull: ['$$edge.edgeType', null] }, null] },
                { $ne: [{ $ifNull: ['$$edge.condition', null] }, null] },
                { $ne: [count('$$edge.from'), 1] },
                { $lte: [count('$$edge.to'), 1] },
              ],
            },
          ],
        },
      },
    },
  ],
};
const skills = present('$skills');
const kinds = {
  actions: present('$actions'),
  servers: present('$mcpServerNames'),
  plugins: present('$plugins'),
  artifacts: { $ne: [{ $ifNull: ['$artifacts', ''] }, ''] },
  code: present('$tool_resources.execute_code.file_ids'),
  files: {
    $or: [
      present('$tool_resources.file_search.file_ids'),
      present('$tool_resources.context.file_ids'),
    ],
  },
  skills: {
    $cond: [
      { $eq: [{ $type: '$skills_scope' }, 'missing'] },
      { $or: [skills, { $eq: ['$skills_enabled', true] }] },
      {
        $and: [
          { $eq: ['$skills_enabled', true] },
          {
            $or: [
              { $eq: ['$skills_scope', SkillsScope.all] },
              { $and: [{ $eq: ['$skills_scope', SkillsScope.selected] }, skills] },
            ],
          },
        ],
      },
    ],
  },
  subagents: {
    $or: [
      { $eq: ['$subagents.enabled', true] },
      { $and: [{ $eq: ['$subagents.graphsEnabled', true] }, present('$subagents.graphs')] },
      present('$agent_ids'),
      handoffs,
    ],
  },
} satisfies Partial<Record<AgentAbility, object>>;

export const abilities: { $setUnion: object[] } = {
  $setUnion: [
    {
      $map: {
        input: {
          $filter: {
            input: array('$tools'),
            as: 'name',
            cond: { $and: [{ $eq: [{ $type: '$$name' }, 'string'] }, { $ne: ['$$name', ''] }] },
          },
        },
        as: 'tool',
        in: toolKind,
      },
    },
    ...Object.entries(kinds).map(([kind, condition]) => ({ $cond: [condition, [kind], []] })),
  ],
};
