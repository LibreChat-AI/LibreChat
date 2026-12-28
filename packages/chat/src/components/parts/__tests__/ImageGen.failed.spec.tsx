/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { initEnglish } from '../../../__fixtures__/i18n';
import ImageGen from '../ImageGen';

/* Its own file: the other suites replace `isError`, which is part of what is tested here. */

beforeAll(initEnglish);

const failed = 'Error: OpenAI image editing could not use this request (status 400).';

it.each([
  ['image_edit_oai', 'Image edit failed', 'Image edited'],
  ['image_gen_oai', 'Image generation failed', 'Image created'],
])('a %s call that answered with an error is not reported as done', (toolName, label, done) => {
  render(
    <ImageGen
      initialProgress={1}
      isSubmitting={false}
      toolName={toolName}
      args="{}"
      output={failed}
      runStepStatus="completed"
    />,
  );

  expect(screen.getAllByText(label)).not.toHaveLength(0);
  expect(screen.queryByText(done)).not.toBeInTheDocument();
});
