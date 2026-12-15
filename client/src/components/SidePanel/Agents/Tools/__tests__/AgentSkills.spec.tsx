import { SkillsScope } from 'librechat-data-provider';
import { useForm, FormProvider } from 'react-hook-form';
import { fireEvent, render, screen } from '@testing-library/react';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import AgentSkills from '../AgentSkills';

let mockGetValues: UseFormReturn<AgentForm>['getValues'];
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => true,
}));

function Harness() {
  const methods = useForm<AgentForm>({
    defaultValues: { skills_enabled: true, skills_scope: SkillsScope.all, skills: [] },
  });
  mockGetValues = methods.getValues;
  return (
    <FormProvider {...methods}>
      <AgentSkills />
    </FormProvider>
  );
}

test('writing new skills is an agent setting that Off takes away', () => {
  render(<Harness />);
  const authoring = screen.getByRole('switch', { name: 'com_ui_skills_write_new' });
  fireEvent.click(authoring);
  expect(mockGetValues('skill_authoring_enabled')).toBe(true);

  fireEvent.click(screen.getByRole('radio', { name: 'com_ui_skills_mode_off' }));
  expect(mockGetValues('skills_scope')).toBe(SkillsScope.none);
  expect(mockGetValues('skills_enabled')).toBe(false);
  expect(mockGetValues('skill_authoring_enabled')).toBe(false);
  expect(authoring).toBeDisabled();
});
