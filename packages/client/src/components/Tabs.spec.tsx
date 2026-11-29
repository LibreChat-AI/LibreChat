import React from 'react';
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { Tabs, TabsContent } from './Tabs';

it('lets a dialog provide tabpanel spacing while preserving the default', () => {
  const panel = (flush: boolean) => (
    <Tabs defaultValue="files">
      <TabsContent value="files" flush={flush}>
        Files
      </TabsContent>
    </Tabs>
  );
  const { rerender } = render(panel(false));
  expect(screen.getByRole('tabpanel')).toHaveClass('mt-2', 'p-6');
  rerender(panel(true));
  expect(screen.getByRole('tabpanel')).not.toHaveClass('p-6');
});
