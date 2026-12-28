import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { useCreateAgentApiKeyMutation } from 'librechat-data-provider/react-query';
import { render, fireEvent, waitFor } from 'test/layout-test-utils';
import Create from '../Create';

jest.mock('librechat-data-provider/react-query', () => ({
  ...jest.requireActual('librechat-data-provider/react-query'),
  useCreateAgentApiKeyMutation: jest.fn(),
}));

const mockCreate = useCreateAgentApiKeyMutation as jest.Mock;

const createdKey = {
  id: 'new-1',
  name: 'CI key',
  key: 'lc-secret-full-key',
  keyPrefix: 'lc-secret',
  createdAt: '2026-06-13T00:00:00Z',
};

describe('Create', () => {
  let mutateAsync: jest.Mock;

  beforeEach(() => {
    mutateAsync = jest.fn().mockResolvedValue(createdKey);
    mockCreate.mockReturnValue({ mutateAsync, isLoading: false });
  });

  it('keeps Create disabled until a non-empty name is entered', () => {
    const { getByRole, getByLabelText } = render(
      <Create onCreated={jest.fn()} onCancel={jest.fn()} />,
    );
    expect(getByRole('button', { name: 'Create' })).toBeDisabled();

    fireEvent.change(getByLabelText('Key name'), { target: { value: '   ' } });
    expect(getByRole('button', { name: 'Create' })).toBeDisabled();

    fireEvent.change(getByLabelText('Key name'), { target: { value: 'CI key' } });
    expect(getByRole('button', { name: 'Create' })).toBeEnabled();
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it('submits the trimmed name with the default 30-day expiration', async () => {
    const onCreated = jest.fn();
    const { getByRole, getByLabelText } = render(
      <Create onCreated={onCreated} onCancel={jest.fn()} />,
    );

    fireEvent.change(getByLabelText('Key name'), { target: { value: '  CI key  ' } });
    fireEvent.click(getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdKey));

    const payload = mutateAsync.mock.calls[0][0];
    expect(payload.name).toBe('CI key');
    const diffDays = (new Date(payload.expiresAt).getTime() - Date.now()) / 86400000;
    expect(diffDays).toBeGreaterThan(29.9);
    expect(diffDays).toBeLessThanOrEqual(30.1);
    // Unchecked, the key makes no choice and follows the deployment.
    expect(payload).not.toHaveProperty('mcpStrict');
    expect(payload).not.toHaveProperty('ownChatsOnly');
  });

  it('asks for a key whose runs need every MCP server when the box is checked', async () => {
    const onCreated = jest.fn();
    const { getByRole, getByLabelText } = render(
      <Create onCreated={onCreated} onCancel={jest.fn()} />,
    );

    fireEvent.change(getByLabelText('Key name'), { target: { value: 'Strict key' } });
    const strict = getByRole('checkbox', { name: 'Only run when every MCP server is ready' });
    expect(strict).toHaveAccessibleDescription(/goes on without that server/);
    fireEvent.click(strict);
    fireEvent.click(getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdKey));
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({ name: 'Strict key', mcpStrict: true });
  });

  it('asks for a key that reaches only its own chats when the box is checked', async () => {
    const onCreated = jest.fn();
    const { getByRole, getByLabelText } = render(
      <Create onCreated={onCreated} onCancel={jest.fn()} />,
    );

    fireEvent.change(getByLabelText('Key name'), { target: { value: 'Own chats' } });
    const own = getByRole('checkbox', { name: 'Only chats this key has taken part in' });
    expect(own).not.toBeChecked();
    expect(own).toHaveAccessibleDescription(/can't change this after you create the key/);
    fireEvent.click(own);
    fireEvent.click(getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdKey));
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({ name: 'Own chats', ownChatsOnly: true });
  });

  it('calls onCancel from the cancel button', () => {
    const onCancel = jest.fn();
    const { getByRole } = render(<Create onCreated={jest.fn()} onCancel={onCancel} />);
    fireEvent.click(getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('does not call onCreated when creation fails', async () => {
    mutateAsync.mockRejectedValue(new Error('boom'));
    const onCreated = jest.fn();
    const { getByRole, getByLabelText } = render(
      <Create onCreated={onCreated} onCancel={jest.fn()} />,
    );
    fireEvent.change(getByLabelText('Key name'), { target: { value: 'CI key' } });
    fireEvent.click(getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalled());
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('disables actions while creating and preserves label width with a 16px spinner', () => {
    mockCreate.mockReturnValue({ mutateAsync, isLoading: true });
    const { getByRole, getByText } = render(<Create onCreated={jest.fn()} onCancel={jest.fn()} />);
    const submit = getByRole('button', { name: 'Create' });
    expect(submit).toBeDisabled();
    expect(submit).toHaveAttribute('aria-busy', 'true');
    const hiddenLabel = getByText('Create');
    expect(hiddenLabel).toHaveClass('opacity-0');
    expect(hiddenLabel).toHaveAttribute('aria-hidden', 'true');
    const spinner = submit.querySelector('svg.spinner');
    expect(spinner).toHaveAttribute('width', '16');
    expect(spinner).toHaveAttribute('height', '16');
    expect(getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });
});
