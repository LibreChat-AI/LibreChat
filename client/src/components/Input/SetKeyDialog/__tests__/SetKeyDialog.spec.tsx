import axios from 'axios';
import userEvent from '@testing-library/user-event';
import { EModelEndpoint } from 'librechat-data-provider';
import { render, screen, waitFor } from 'test/layout-test-utils';
import SetKeyDialog from '../SetKeyDialog';

describe('SetKeyDialog', () => {
  it('opens with focus in the Google key field, past the hidden credentials upload', async () => {
    jest.spyOn(axios, 'get').mockResolvedValue({ data: { expiresAt: null } });
    render(<SetKeyDialog open onOpenChange={jest.fn()} endpoint={EModelEndpoint.google} />);

    const field = await screen.findByLabelText('Google API Key');
    await waitFor(() => expect(field).toHaveFocus());
  });

  it('reaches the Google setup links by keyboard from the info control', async () => {
    jest.spyOn(axios, 'get').mockResolvedValue({ data: { expiresAt: null } });
    const user = userEvent.setup();
    render(<SetKeyDialog open onOpenChange={jest.fn()} endpoint={EModelEndpoint.google} />);

    await waitFor(() => expect(screen.getByLabelText('Google API Key')).toHaveFocus());
    const info = screen.getAllByRole('button', { name: 'More info' })[0];
    info.focus();
    await user.keyboard('{Enter}');
    await user.tab();
    expect(screen.getByRole('link', { name: 'Enable Vertex AI' })).toHaveFocus();
  });
});
