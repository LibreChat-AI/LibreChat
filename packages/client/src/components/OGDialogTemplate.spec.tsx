import React from 'react';
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from './OriginalDialog';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

/**
 * A dialog reads its edge, inline padding, header gap and title from theme roles. The template
 * cleared the edge with `border-none`, so a theme's stroke never reached a templated dialog.
 */
describe('OGDialog chrome roles', () => {
  it('keeps a caller’s own title size, weight and padding over the roles', () => {
    render(
      <OGDialog open={true}>
        <OGDialogContent className="p-4">
          <OGDialogTitle className="text-sm font-medium">Rename</OGDialogTitle>
        </OGDialogContent>
      </OGDialog>,
    );

    const title = screen.getByRole('heading', { name: 'Rename' });
    expect(title).toHaveClass('text-sm', 'font-medium');
    expect(title).not.toHaveClass(
      'text-(length:--theme-dialog-title-size)',
      'leading-(--theme-dialog-title-leading)',
      'font-theme-dialog-title-weight',
    );
    const dialog = screen.getByRole('dialog', { name: 'Rename' });
    expect(dialog).toHaveClass('p-4');
    expect(dialog).not.toHaveClass('px-theme-dialog-x');
  });
});
