import { expect, test } from '@playwright/test';
import { AIMessage, HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import {
  isGoogleLike,
  projectArtifactPayload,
  projectAnthropicArtifactContent,
} from '@librechat/agents';
import type { Provider } from '../../../../packages/api/src/mcp/types';
import { getImageAttachmentContent } from '../../../../packages/api/src/files/resize';
import { formatToolContent } from '../../../../packages/api/src/mcp/parsers';

test('unknown-provider MCP images remain displayable without vision input @scenario:mcp-unknown-display-images', () => {
  const [content, artifact] = formatToolContent(
    { content: [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }] },
    'mistralai' as Provider,
  );
  expect(artifact).toBeDefined();
  if (!artifact) {
    throw new Error('Missing image artifact');
  }
  expect(getImageAttachmentContent(artifact)).toEqual([
    { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } },
  ]);
  const message = new ToolMessage({ content, artifact, tool_call_id: 'image-call' });
  for (const project of [projectArtifactPayload, projectAnthropicArtifactContent]) {
    const projected = project([message]);
    expect(projected).toHaveLength(1);
    expect(projected[0].content).toBe(content);
  }
});

test('vertexai MCP screenshot images reach artifact projection intact without base64 in tool text @scenario:mcp-vertexai-images', () => {
  const screenshotBase64 = Buffer.alloc(614_833, 0x41).toString('base64');
  const expectedUrl = `data:image/png;base64,${screenshotBase64}`;
  const [content, artifact] = formatToolContent(
    {
      content: [
        { type: 'text', text: 'Viewport captured' },
        { type: 'image', mimeType: 'image/png', data: screenshotBase64 },
      ],
    },
    'vertexai',
  );
  expect(content).toBe('Viewport captured');
  expect(content).not.toContain(screenshotBase64.slice(0, 32));
  expect(artifact).toEqual({
    content: [{ type: 'image_url', image_url: { url: expectedUrl } }],
  });
  expect(getImageAttachmentContent(artifact)).toEqual([
    { type: 'image_url', image_url: { url: expectedUrl } },
  ]);
  expect(isGoogleLike('vertexai')).toBe(true);

  const aiCall = new AIMessage({
    content: '',
    tool_calls: [{ id: 'vertex-image-call', name: 'browser_take_screenshot', args: {} }],
  });
  const toolMessage = new ToolMessage({
    content,
    artifact,
    tool_call_id: 'vertex-image-call',
    name: 'browser_take_screenshot',
  });
  const projected = projectArtifactPayload([aiCall, toolMessage], 400_000);
  const humanMessage = projected[projected.length - 1];
  expect(humanMessage).toBeInstanceOf(HumanMessage);
  expect(humanMessage.content).toEqual(
    expect.arrayContaining([
      { type: 'text', text: 'Viewport captured' },
      { type: 'image_url', image_url: { url: expectedUrl } },
    ]),
  );
});
