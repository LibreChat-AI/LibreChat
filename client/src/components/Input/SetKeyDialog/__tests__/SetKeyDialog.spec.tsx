import axios from 'axios';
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
});
