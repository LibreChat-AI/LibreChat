import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import Moved from '../Moved';

function Landed() {
  const { pathname, search, hash } = useLocation();
  return <div data-testid="landed">{`${pathname}${search}${hash}`}</div>;
}

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/projects" element={<Moved to="/workspace/projects" />} />
        <Route
          path="/projects/:projectId"
          element={<Moved to="/workspace/projects/:projectId" />}
        />
        <Route path="/agents/:category" element={<Moved to="/workspace/marketplace/:category" />} />
        <Route path="/workspace/marketplace/:category" element={<Landed />} />
        <Route path="/workspace/projects" element={<Landed />} />
        <Route path="/workspace/projects/:projectId" element={<Landed />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Moved', () => {
  it('sends an old projects link to the workspace with its query', () => {
    renderAt('/projects?new=1');
    expect(screen.getByTestId('landed')).toHaveTextContent('/workspace/projects?new=1');
  });

  it('keeps the project id, query and hash of an old project link', () => {
    renderAt('/projects/abc123?file=notes.md#chats');
    expect(screen.getByTestId('landed')).toHaveTextContent(
      '/workspace/projects/abc123?file=notes.md#chats',
    );
  });

  it('keeps the category and filters of an old marketplace link', () => {
    renderAt('/agents/all?q=invoice&mine=1');
    expect(screen.getByTestId('landed')).toHaveTextContent(
      '/workspace/marketplace/all?q=invoice&mine=1',
    );
  });
});
