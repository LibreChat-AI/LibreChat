import { z } from 'zod';
import { Tools, Constants, normalizeServerName } from 'librechat-data-provider';
import { Constants as AgentConstants, ReadFileToolDefinition } from '@librechat/agents';
import type { LCTool } from '@librechat/agents';
import type {
  CompletedToolProfile,
  FileContent,
  ProfiledCall,
  ToolProfile,
  ToolProfiler,
} from './portable';
import {
  coerceArgsObject,
  isBackgroundRequested,
  RUN_IN_BACKGROUND_ARG,
  stripRunInBackgroundArg,
} from '../background';
import { CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME } from '../tools';
import { omitEmptyOptionalToolArgs } from '~/mcp/arguments';
import { ownsIntentParam, stripIntentArg } from '../intent';
import { commandWithArguments } from '~/code/command';
import { getMCPSignInRunner } from '~/mcp/signin';
import { getServerToolName } from '~/mcp/alias';
import { dropsEmptyArgs } from '~/tools/empty';
import { isSkillFilePath } from '../skills';
import { AGENT_FOLDER } from './portable';

interface ToolSurface {
  toolDefinitions?: readonly LCTool[];
  toolRegistry?: ReadonlyMap<string, LCTool>;
}

/** What an agent of a run tells about its tools. */
export interface ProfiledAgent extends ToolSurface {
  liveTools?: ToolSurface;
  codeEnvAvailable?: boolean;
  codeExecutionContext?: { environmentType?: string };
  accessibleSkillIds?: readonly unknown[];
  skillAuthoringAvailable?: boolean;
  backgroundToolNames?: readonly string[];
}

const shellInput = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
});
const scriptInput = z.object({ code: z.string().min(1) });
const fileInput = z.object({ path: z.string().min(1) });
const searchInput = z.object({
  query: z.string().min(1),
  images: z.literal(false).optional(),
  videos: z.literal(false).optional(),
});
const outputPart = z.union([
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string() }) }),
]);
const DATA_URL = /^data:([^;,]+);base64,(.+)$/;

/** Every definition the agent has of a tool, the one the model was given first. */
function findDefinitions(agent: ProfiledAgent, name: string): LCTool[] {
  return [agent, agent.liveTools].flatMap((surface) => {
    const given = surface?.toolDefinitions?.find((definition) => definition.name === name);
    const registered = surface?.toolRegistry?.get(name);
    return [given, registered].filter((definition) => definition != null);
  });
}

/** §7.3.6: the name and the arguments that the server would get, without what LibreChat added. */
function profileMcp(
  agent: ProfiledAgent,
  definitions: LCTool[],
  { toolName, toolInput }: ProfiledCall,
): ToolProfile | undefined {
  const [definition] = definitions;
  const { serverName, parameters } = definition;
  /** It asks the person to sign in, and no server is called. */
  if (!serverName || definitions.some((entry) => getMCPSignInRunner(entry) != null)) {
    return undefined;
  }
  const suffix = `${Constants.mcp_delimiter}${normalizeServerName(serverName)}`;
  const own = definitions.map(getServerToolName).find((name) => name != null);
  const name = own ?? (toolName.endsWith(suffix) ? toolName.slice(0, -suffix.length) : undefined);
  if (!name) {
    return undefined;
  }
  let args: unknown = toolInput;
  const declaresBackground = parameters?.properties?.[RUN_IN_BACKGROUND_ARG] != null;
  if (!declaresBackground || agent.backgroundToolNames?.includes(toolName)) {
    args = stripRunInBackgroundArg(args);
  }
  if (!ownsIntentParam(definition)) {
    args = stripIntentArg(args);
  }
  if (definitions.some(dropsEmptyArgs)) {
    args = omitEmptyOptionalToolArgs(args, parameters);
  }
  return { name: 'mcp', input: { name, arguments: coerceArgsObject(args) ?? {} } };
}

/** The file in the sandbox that a path means. A connected computer keeps its folder to itself. */
function sandboxPath(agent: ProfiledAgent, input: unknown): string | undefined {
  const parsed = fileInput.safeParse(input);
  if (
    !parsed.success ||
    agent.codeEnvAvailable !== true ||
    agent.codeExecutionContext?.environmentType === 'attached'
  ) {
    return undefined;
  }
  const { path } = parsed.data;
  if (isSkillFilePath(path) || path.endsWith('/')) {
    return undefined;
  }
  return path.startsWith('/') ? path : `${AGENT_FOLDER}/${path}`;
}

const hasSkills = (agent: ProfiledAgent): boolean =>
  agent.skillAuthoringAvailable === true || (agent.accessibleSkillIds?.length ?? 0) > 0;

function toContent(output: unknown): FileContent[] | undefined {
  const parts = z
    .array(outputPart)
    .safeParse(typeof output === 'string' ? [{ type: 'text', text: output }] : output);
  if (!parts.success) {
    return undefined;
  }
  const content: FileContent[] = [];
  for (const part of parts.data) {
    if (part.type === 'text') {
      content.push(part);
      continue;
    }
    const [, media_type, data] = DATA_URL.exec(part.image_url.url) ?? [];
    if (!data) {
      return undefined;
    }
    content.push({ type: 'binary', media_type, data });
  }
  return content;
}

/** Tells portable hooks what the tools of a run do. `agents` may get more agents while it runs. */
export function createToolProfiler(agents: ReadonlyMap<string, ProfiledAgent>): ToolProfiler {
  /** Skills are looked up by name among those of every agent, before the sandbox is asked. */
  const mayBeSkill = (path: unknown): boolean =>
    typeof path === 'string' && path.indexOf('/') > 0 && [...agents.values()].some(hasSkills);

  const pending: ToolProfiler['pending'] = (call) => {
    const { toolName, toolInput, executingAgentId } = call;
    const agent = executingAgentId == null ? undefined : agents.get(executingAgentId);
    const definitions = agent ? findDefinitions(agent, toolName) : [];
    if (!agent || definitions.length === 0) {
      return undefined;
    }
    /** A caller or an action may use one of the names below, so a name alone says nothing. */
    const kinds = new Set(definitions.map(({ toolType }) => toolType));
    kinds.delete(undefined);
    if (kinds.size !== 1) {
      return undefined;
    }
    if (kinds.has('mcp')) {
      return profileMcp(agent, definitions, call);
    }
    if (!kinds.has('builtin')) {
      return undefined;
    }
    switch (toolName) {
      case AgentConstants.BASH_TOOL: {
        const { data } = shellInput.safeParse(toolInput);
        return (
          data && {
            name: 'shell',
            input: { command: commandWithArguments(data.command, data.args) },
          }
        );
      }
      case AgentConstants.BASH_PROGRAMMATIC_TOOL_CALLING: {
        const { data } = scriptInput.safeParse(toolInput);
        return data && { name: 'shell', input: { command: data.code } };
      }
      case ReadFileToolDefinition.name: {
        const path = mayBeSkill(toolInput.path) ? undefined : sandboxPath(agent, toolInput);
        return path === undefined ? undefined : { name: 'file.read', input: { path } };
      }
      case CREATE_FILE_TOOL_NAME:
      case EDIT_FILE_TOOL_NAME: {
        const path = sandboxPath(agent, toolInput);
        const kind = toolName === EDIT_FILE_TOOL_NAME ? 'edit' : 'write';
        return path === undefined
          ? undefined
          : { name: 'file.modify', input: { operations: [{ kind, path }] } };
      }
      case Tools.web_search: {
        const { data } = searchInput.safeParse(toolInput);
        return data && { name: 'web.search', input: { queries: [data.query] } };
      }
      default:
        return undefined;
    }
  };

  return {
    pending,
    completed(call, output): CompletedToolProfile | undefined {
      const profile = pending(call);
      const agent = agents.get(call.executingAgentId ?? '');
      /** Work sent to the background has no result yet, only a receipt. */
      const isReceipt =
        agent?.backgroundToolNames?.includes(call.toolName) === true &&
        isBackgroundRequested(call.toolInput);
      if (!profile || isReceipt) {
        return undefined;
      }
      if (profile.name === 'file.modify') {
        return { ...profile, result: {} };
      }
      if (profile.name !== 'mcp' && profile.name !== 'file.read') {
        /** No hook is told the exit code of a command or the list of what a search found. */
        return undefined;
      }
      const content = toContent(output);
      if (!content) {
        return undefined;
      }
      if (profile.name === 'file.read') {
        return { ...profile, result: { content } };
      }
      return {
        ...profile,
        result: {
          content: content.map((part) =>
            part.type === 'text'
              ? part
              : { type: 'image', mimeType: part.media_type, data: part.data },
          ),
        },
      };
    },
  };
}
