import {
  Bot,
  Store,
  Cable,
  Blocks,
  Search,
  BookOpen,
  SquarePen,
  MessagesSquare,
  ChartNoAxesColumn,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

/**
 * One glyph per app section, shared by the sidebar and every other surface that names the
 * section (empty states, menus, chips, marketplace kinds), so the two cannot drift apart.
 * Call sites keep their own size and color; only the glyph comes from here.
 */
export type Section =
  | 'newChat'
  | 'search'
  | 'chats'
  | 'agents'
  | 'prompts'
  | 'skills'
  | 'mcp'
  | 'marketplace'
  | 'insights';

export const SectionIcons: Readonly<Record<Section, LucideIcon>> = {
  newChat: SquarePen,
  search: Search,
  chats: MessagesSquare,
  agents: Bot,
  prompts: BookOpen,
  skills: Blocks,
  mcp: Cable,
  marketplace: Store,
  insights: ChartNoAxesColumn,
};
