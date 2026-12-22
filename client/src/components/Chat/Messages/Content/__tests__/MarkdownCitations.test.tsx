import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import type { SearchResultData } from 'librechat-data-provider';
import { SearchContext } from '~/Providers';
import Markdown from '../Markdown';

const searchResults: Record<string, SearchResultData> = {
  '0': {
    turn: 0,
    organic: [
      { link: 'https://north.example/report', title: 'North report' },
      { link: 'https://west.example/report', title: 'West report' },
    ],
  },
};

const draw = (content: string) =>
  render(
    <RecoilRoot>
      <SearchContext.Provider value={{ searchResults }}>
        <Markdown content={content} isLatestMessage={false} />
      </SearchContext.Provider>
    </RecoilRoot>,
  );

/** The chat package takes markers out only where nothing draws them, and this app does. */
describe('citations in a reply', () => {
  it.each([
    ['as characters', '\ue202turn0search0', '\ue200\ue202turn0search0\ue202turn0search1\ue201'],
    ['as escapes', '\\ue202turn0search0', '\\ue200\\ue202turn0search0\\ue202turn0search1\\ue201'],
  ])('are drawn as links to their sources when written %s', (_, anchor, group) => {
    const { container } = draw(`North grew.${anchor}\n\nBoth grew. ${group}`);
    const links = screen.getAllByRole('link').map((link) => link.getAttribute('href'));
    expect(links).toEqual(['https://north.example/report', 'https://north.example/report']);
    expect(container).not.toHaveTextContent(/turn0|ue20/);
  });
});
