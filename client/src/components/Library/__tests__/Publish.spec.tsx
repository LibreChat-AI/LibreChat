import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Artifact } from '~/common';
import Publish from '../Publish';

const mockMutate = jest.fn();
const mockShowToast = jest.fn();
let mockIsLoading = false;

jest.mock('~/data-provider', () => ({
  usePublishArtifact: () => ({ mutate: mockMutate, isLoading: mockIsLoading }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual('@librechat/client');
  return {
    ...actual,
    TooltipAnchor: ({ render: trigger }: { render: React.ReactNode }) => trigger,
    useToastContext: () => ({ showToast: mockShowToast }),
  };
});

const artifact: Artifact = {
  id: 'chart_text/html_chart_msg-1',
  type: 'text/html',
  title: 'Chart',
  messageId: 'msg-1',
  content: '<p>1</p>',
  lastUpdateTime: 0,
};

const renderPublish = (value: Artifact = artifact) =>
  render(
    <MemoryRouter>
      <Publish artifact={value} />
    </MemoryRouter>,
  );

const axiosError = (data: Record<string, unknown>) =>
  Object.assign(new Error('request failed'), { isAxiosError: true, response: { data } });

beforeEach(() => {
  mockMutate.mockReset();
  mockShowToast.mockReset();
  mockIsLoading = false;
});

describe('Publish', () => {
  it('is not offered for a type the library does not take or without a message', () => {
    const { container, rerender } = renderPublish({ ...artifact, type: 'application/vnd.code' });
    expect(container).toBeEmptyDOMElement();
    rerender(
      <MemoryRouter>
        <Publish artifact={{ ...artifact, messageId: undefined }} />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('sends the message and the panel keys, never the content', async () => {
    renderPublish();
    fireEvent.click(screen.getByTestId('artifact-publish-button'));
    fireEvent.change(screen.getByLabelText('com_ui_library_field_title'), {
      target: { value: '  Weekly chart ' },
    });
    fireEvent.click(screen.getByTestId('artifact-publish-submit'));

    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    const [body] = mockMutate.mock.calls[0];
    expect(body).toEqual({
      messageId: 'msg-1',
      artifact: { identifier: 'lc-no-identifier', type: 'text/html', title: 'Chart' },
      title: 'Weekly chart',
    });
    expect(JSON.stringify(body)).not.toContain('<p>1</p>');
  });

  it('shows the published item with a link to it', async () => {
    mockMutate.mockImplementation((_body, { onSuccess }) => onSuccess({ id: 'item-1' }));
    renderPublish();
    fireEvent.click(screen.getByTestId('artifact-publish-button'));
    fireEvent.click(screen.getByTestId('artifact-publish-submit'));

    const link = await screen.findByRole('link', { name: 'com_ui_library_open' });
    expect(link).toHaveAttribute('href', '/artifacts/item-1');
    expect(screen.queryByRole('button', { name: 'com_ui_cancel' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_done' }));
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: 'com_ui_library_open' })).toBeNull(),
    );
  });

  it.each([
    [2048, '2'],
    [1536, '1.5'],
    [200, '0.2'],
  ])('explains a refusal by its code, naming a %d byte limit', async (maxBytes, shown) => {
    mockMutate.mockImplementation((_body, { onError }) =>
      onError(axiosError({ code: 'artifact_too_large', maxBytes })),
    );
    renderPublish();
    fireEvent.click(screen.getByTestId('artifact-publish-button'));
    fireEvent.click(screen.getByTestId('artifact-publish-submit'));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith({
        status: 'error',
        message: `com_ui_library_error_size:${shown}`,
      }),
    );
  });

  it('falls back to a general message for an unknown failure', async () => {
    mockMutate.mockImplementation((_body, { onError }) => onError(new Error('network')));
    renderPublish();
    fireEvent.click(screen.getByTestId('artifact-publish-button'));
    fireEvent.click(screen.getByTestId('artifact-publish-submit'));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith({
        status: 'error',
        message: 'com_ui_library_publish_error',
      }),
    );
  });

  it('cannot be submitted without a title', () => {
    renderPublish({ ...artifact, title: '' });
    fireEvent.click(screen.getByTestId('artifact-publish-button'));
    expect(screen.getByTestId('artifact-publish-submit')).toBeDisabled();
  });
});
