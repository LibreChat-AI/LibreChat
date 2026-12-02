import React from 'react';
import { ComponentTypes } from 'librechat-data-provider';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import type { TSetOption } from 'librechat-data-provider';
import DynamicCombobox from '../DynamicCombobox';
import { ChatContext } from '~/Providers';

type ChatContextValue = React.ContextType<typeof ChatContext>;

const chatContextValue = { preset: null } as unknown as ChatContextValue;

const title = String('Parameters');

function setup(inDialog: boolean) {
  const commit = jest.fn();
  const setOption = jest.fn(() => commit) as unknown as TSetOption;
  const field = (
    <ChatContext.Provider value={chatContextValue}>
      <DynamicCombobox
        settingKey="promptCacheTtl"
        label="Prompt Cache Duration"
        description="How long the cache lives"
        component={ComponentTypes.Combobox}
        type="string"
        options={['5m', '1h']}
        defaultValue="1h"
        setOption={setOption}
        conversation={{}}
      />
    </ChatContext.Provider>
  );
  render(
    inDialog ? (
      <OGDialog open>
        <OGDialogContent>
          <OGDialogTitle>{title}</OGDialogTitle>
          {field}
        </OGDialogContent>
      </OGDialog>
    ) : (
      field
    ),
  );
  return setOption;
}

describe('DynamicCombobox', () => {
  it.each([true, false])('opens and changes its value (inside a dialog: %s)', async (inDialog) => {
    const setOption = setup(inDialog);

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: '5m' }));

    await waitFor(() => expect(setOption).toHaveBeenCalledWith('promptCacheTtl'));
  });

  it('keeps its list inside the dialog so the dialog does not block it', async () => {
    setup(true);

    fireEvent.click(screen.getByRole('combobox'));
    const option = await screen.findByRole('option', { name: '5m' });

    expect(option.closest('[role="dialog"]')).not.toBeNull();
  });

  it('carries the description on an info trigger rather than the control', () => {
    setup(false);

    expect(screen.getByRole('button', { name: 'How long the cache lives' })).toBeInTheDocument();
  });
});
