import { RecoilRoot } from 'recoil';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import type { PageProps } from '~/components/Exhibit/Page';
import Artifact from '../Artifact';

const mockReset = jest.fn();
jest.mock('~/hooks/useResetNewConvo', () => ({ __esModule: true, default: () => mockReset }));
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { name: '', username: 'ana', email: 'ana@example.com' } }),
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Workspace/Toggle', () => ({ __esModule: true, default: () => null }));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { exhibitsFileSizeLimit: 1_048_576 } }),
}));
/** What it shows is covered by its own test. */
jest.mock('~/components/Exhibit/Page', () => ({
  __esModule: true,
  default: ({ artifactId, version, userName, onShow, onAsk, fileLimit }: PageProps) => (
    <>
      <output>{`${artifactId} ${version} ${userName} ${fileLimit}`}</output>
      <button type="button" aria-label="show" onClick={() => onShow(2)} />
      <button type="button" aria-label="ask" onClick={() => onAsk('Change it')} />
    </>
  ),
}));

function Place() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <p>{`${pathname}${search}`}</p>
      <button type="button" aria-label="back" onClick={() => navigate(-1)} />
    </>
  );
}
const open = (address: string) =>
  render(
    <RecoilRoot>
      <MemoryRouter initialEntries={[address]}>
        <Place />
        <Routes>
          <Route path="a/:artifactId" element={<Artifact />} />
          <Route path="c/:conversationId" element={null} />
        </Routes>
      </MemoryRouter>
    </RecoilRoot>,
  );

it.each([
  ['/a/one', 'live'],
  ['/a/one?v=3', '3'],
  ['/a/one?v=0', 'live'],
  ['/a/one?v=latest', 'live'],
  ['/a/one?v=3/../../x', 'live'],
])('reads the version from %s', (address, version) => {
  open(address);
  /** The largest file comes from the server's settings, for the editor to say so before saving. */
  expect(screen.getByRole('status')).toHaveTextContent(`one ${version} ana 1048576`);
});

it('puts the version that is chosen into the address', () => {
  open('/a/one');
  fireEvent.click(screen.getByRole('button', { name: 'show' }));
  expect(screen.getByRole('status')).toHaveTextContent('one 2 ana');
  expect(screen.getByText('/a/one?v=2')).toBeInTheDocument();
});

it('begins a new chat with the request in its composer, and does not send it', () => {
  open('/a/one?v=2');
  fireEvent.click(screen.getByRole('button', { name: 'ask' }));
  expect(screen.getByText('/c/new?prompt=Change+it')).toBeInTheDocument();
  expect(mockReset).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'back' }));
  expect(screen.getByRole('status')).toHaveTextContent('one 2 ana');
});
