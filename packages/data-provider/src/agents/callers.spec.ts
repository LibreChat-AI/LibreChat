import { CALLER_DEFAULTS, callerMay } from './callers';

const agent = { id: 'agent_1' };

describe('callerMay', () => {
  it('follows the default while the owner has not chosen', () => {
    expect(CALLER_DEFAULTS).toEqual({ parameters: true, instructions: true });
    for (const unset of [undefined, null]) {
      const open = { ...agent, allow_parameter_overrides: unset, allow_caller_instructions: unset };
      expect(callerMay(open, 'parameters')).toBe(true);
      expect(callerMay(open, 'instructions')).toBe(true);
    }
  });

  it('reads each switch on its own', () => {
    const fixed = { ...agent, allow_parameter_overrides: false };
    expect(callerMay(fixed, 'parameters')).toBe(false);
    expect(callerMay(fixed, 'instructions')).toBe(true);

    const closed = { ...agent, allow_caller_instructions: false };
    expect(callerMay(closed, 'parameters')).toBe(true);
    expect(callerMay(closed, 'instructions')).toBe(false);
  });

  it('never limits a plain model chat, which has no owner', () => {
    const plain = { allow_parameter_overrides: false, allow_caller_instructions: false };
    for (const id of [undefined, null, 'openAI__gpt-5']) {
      expect(callerMay({ ...plain, id }, 'parameters')).toBe(true);
      expect(callerMay({ ...plain, id }, 'instructions')).toBe(true);
    }
  });
});
