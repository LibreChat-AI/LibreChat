import type { MouseEvent, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { GridMeasurements } from '~/components/ui/VirtualGrid';
import type { Ability } from './abilities';

export interface Entry {
  id: string;
  name: string;
  icon: LucideIcon;
  image?: string;
  description?: string;
  author?: string;
  category?: string;
  updated?: string | number | Date;
  abilities?: Ability[];
  kind?: string;
  installs?: string;
  badge?: ReactNode;
  to?: string;
  state?: unknown;
  onOpen?: (event: MouseEvent<HTMLElement>) => void;
  dialog?: boolean;
}

export interface EntryGroup {
  id: string;
  label?: string;
  entries: Entry[];
}

export type Layout = 'agents' | 'listings' | 'all';

export interface Place {
  offset: number;
  opened?: string;
  sizes?: GridMeasurements;
}
