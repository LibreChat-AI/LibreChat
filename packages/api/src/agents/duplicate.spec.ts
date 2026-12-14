import { omitOfficialStatusFromDuplicate } from './duplicate';

describe('omitOfficialStatusFromDuplicate', () => {
  it('does not transfer official status to the duplicate', () => {
    const source = { id: 'agent_source', name: 'Official agent', is_official: true };

    expect(omitOfficialStatusFromDuplicate(source)).toEqual({
      id: 'agent_source',
      name: 'Official agent',
    });
    expect(source.is_official).toBe(true);
  });

  it('leaves other source data unchanged when status is absent', () => {
    const source = { id: 'agent_source', name: 'Agent' };

    expect(omitOfficialStatusFromDuplicate(source)).toEqual(source);
  });
});
