import { useTranslation } from 'react-i18next';
import { DirectionProvider } from '@radix-ui/react-direction';
import type { ReactNode } from 'react';

/**
 * Radix primitives read their direction from this context, never from `<html dir>`, and fall back
 * to `ltr`. Without it Tabs, Select and menus render `dir="ltr"` subtrees and map arrow keys as LTR
 * inside a right-to-left interface.
 */
export default function Direction({ children }: { children: ReactNode }) {
  const { i18n } = useTranslation();
  return <DirectionProvider dir={i18n.dir()}>{children}</DirectionProvider>;
}
