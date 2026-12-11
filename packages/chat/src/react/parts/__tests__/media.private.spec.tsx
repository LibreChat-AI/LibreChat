/** @jest-environment jsdom */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { MediaBaseContext, ProtectedImageContext, useProtectedImage } from '../media';

function Image({ src }: { src?: string }) {
  const image = useProtectedImage(src);
  return <output data-testid="image">{image.failed ? 'failed' : (image.url ?? 'loading')}</output>;
}

const objectURL = jest.fn(() => 'blob:fixture');
const revokeURL = jest.fn();

beforeAll(() => {
  URL.createObjectURL = objectURL;
  URL.revokeObjectURL = revokeURL;
});

afterEach(() => {
  jest.clearAllMocks();
});

it('loads same-server private images as object URLs and revokes them on unmount', async () => {
  const load = jest.fn(async () => new Blob(['image']));
  const { unmount } = render(
    <MediaBaseContext.Provider value="https://example.test/deployment">
      <ProtectedImageContext.Provider value={load}>
        <Image src="/api/files/azure-private/user/user_1/avatar" />
      </ProtectedImageContext.Provider>
    </MediaBaseContext.Provider>,
  );
  await waitFor(() => expect(screen.getByTestId('image')).toHaveTextContent('blob:fixture'));
  expect(load).toHaveBeenCalledWith(
    '/api/files/azure-private/user/user_1/avatar',
    expect.any(AbortSignal),
  );
  unmount();
  expect(revokeURL).toHaveBeenCalledWith('blob:fixture');
});

it('never sends external image origins to the authenticated loader', () => {
  const load = jest.fn(async () => new Blob());
  render(
    <MediaBaseContext.Provider value="https://example.test/deployment">
      <ProtectedImageContext.Provider value={load}>
        <Image src="https://attacker.test/api/files/azure-private/file/id" />
      </ProtectedImageContext.Provider>
    </MediaBaseContext.Provider>,
  );
  expect(screen.getByTestId('image')).toHaveTextContent(
    'https://attacker.test/api/files/azure-private/file/id',
  );
  expect(load).not.toHaveBeenCalled();
});

it('marks failed private images without exposing their protected URL as an img src', async () => {
  const load = jest.fn(async () => {
    throw new Error('denied');
  });
  render(
    <ProtectedImageContext.Provider value={load}>
      <Image src="/api/files/azure-private/file/id" />
    </ProtectedImageContext.Provider>,
  );
  await waitFor(() => expect(screen.getByTestId('image')).toHaveTextContent('failed'));
});
