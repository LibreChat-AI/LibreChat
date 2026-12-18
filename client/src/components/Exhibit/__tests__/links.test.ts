import { artifactPath, artifactUrl } from '../links';

const mockBase = jest.fn(() => '');
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => mockBase(),
}));

it('names a version only when one was chosen', () => {
  expect(artifactPath('artifact_1')).toBe('/a/artifact_1');
  expect(artifactPath('artifact_1', 3)).toBe('/a/artifact_1?v=3');
  expect(artifactPath('a/b?c')).toBe('/a/a%2Fb%3Fc');
  expect(artifactUrl('artifact_1', 3)).toBe(`${window.location.origin}/a/artifact_1?v=3`);
});

it('keeps the path that LibreChat is served below', () => {
  mockBase.mockReturnValueOnce('/chat');
  expect(artifactUrl('artifact_1')).toBe(`${window.location.origin}/chat/a/artifact_1`);
});
