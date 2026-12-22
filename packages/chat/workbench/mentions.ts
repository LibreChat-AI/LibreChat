import type { ChatMentionSource } from '@librechat/chat/host';

const named = (names: string[]) => names.map((label) => ({ id: label, label }));
const fits = (names: string[], query: string) =>
  named(names).filter(({ label }) => label.toLowerCase().includes(query.toLowerCase()));

const tables = ['revenue', 'orders', 'order_items', 'regions', 'web_visits'];
const reports = ['Orders by week', 'Revenue by region', 'Visits and sign-ups'];

/** One answers from what the page already has, the other as if it asked a server. */
export const mentions: ChatMentionSource[] = [
  {
    id: 'tables',
    label: 'Tables',
    search: (query) => fits(tables, query),
    pick: ({ id }) => ({ insert: `@table(${id})` }),
  },
  {
    id: 'reports',
    label: 'Reports',
    search: (query) =>
      new Promise((resolve) => setTimeout(() => resolve(fits(reports, query)), 400)),
    pick: ({ label }) => ({ insert: `@report(${label})` }),
  },
];
