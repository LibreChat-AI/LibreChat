import React from 'react';
import type { Agent } from 'librechat-data-provider';
import { getDefaultAgentFormValues, processAgentOption } from './forms';

describe('getDefaultAgentFormValues', () => {
  it('uses the scalable user workspace by default', () => {
    expect(getDefaultAgentFormValues().stateful_code_environment).toBe('user');
  });

  it('seeds a new agent with the user workspace preference', () => {
    expect(getDefaultAgentFormValues('agent-user').stateful_code_environment).toBe('agent-user');
  });

  it('uses the semantic success marker for public agent options', () => {
    const option = processAgentOption({
      agent: { id: 'public-agent', name: 'Public agent', isPublic: true } as Agent,
    });

    expect(React.isValidElement(option.icon)).toBe(true);
    expect((option.icon as React.ReactElement<{ className: string }>).props.className).toContain(
      'text-status-success',
    );
  });
});

it('keeps unavailable attachments in each builder tool and names only the owner’s Trash entry', () => {
  const resource = { file_ids: ['cedar', 'missing'] };
  const agent = {
    tool_resources: { file_search: resource, context: resource, execute_code: resource },
  } as Agent;
  const option = processAgentOption({
    agent,
    fileMap: { cedar: { file_id: 'cedar', filename: 'cedar.txt', trashed: true } },
  });
  for (const files of [option.knowledge_files, option.context_files, option.code_files]) {
    expect(files).toMatchObject([
      ['cedar', { filename: 'cedar.txt', availability: 'trashed' }],
      ['missing', { filename: '', availability: 'unavailable' }],
    ]);
  }
});
