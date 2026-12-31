import React from 'react';
import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import type { TConversationPullRequest } from 'librechat-data-provider';
import PullRequestCard from '../Card';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values == null ? key : `${key}:${Object.values(values).join(',')}`,
}));

const pr: TConversationPullRequest = {
  number: 7,
  title: 'Simplify Single Tool Execution Path',
  url: 'https://github.com/o/r/pull/7',
  additions: 12,
  deletions: 3,
  state: 'open',
  isDraft: false,
  mergeable: 'conflicting',
  checks: 'failing',
};

describe('PullRequestCard', () => {
  it('shows conflicts and failing checks as error badges', () => {
    render(<PullRequestCard pullRequest={pr} />);
    const state = screen.getByTestId('pull-request-state-badge');
    const checks = screen.getByTestId('pull-request-checks-badge');
    expect(state).toHaveTextContent('com_ui_pr_state:com_ui_pr_state_conflicts');
    expect(checks).toHaveTextContent('com_ui_pr_checks:com_ui_pr_checks_failing');
    expect(state).toHaveClass('text-status-error');
    expect(checks).toHaveClass('text-status-error');
  });

  it('gives the GitHub mark a viewBox, so shrinking the icon scales it instead of clipping it', () => {
    render(<PullRequestCard pullRequest={pr} />);
    const svg = screen.getByTestId('pull-request-github-link').querySelector('svg');
    expect(svg).toHaveAttribute('viewBox', '0 0 25 25');
  });

  it('dims only the GitHub icon on hover, never the background behind it', () => {
    render(<PullRequestCard pullRequest={pr} />);
    const link = screen.getByTestId('pull-request-github-link');
    expect(link).toHaveClass('hover:text-text-primary');
    expect(link.className).not.toMatch(/hover:bg-/);
  });

  it('puts the GitHub tooltip in the layer the card lives in, not behind it', async () => {
    const layer = document.createElement('div');
    document.body.appendChild(layer);
    render(<PullRequestCard pullRequest={pr} portalElement={layer} />);
    await userEvent.tab();
    expect(screen.getByTestId('pull-request-github-link')).toHaveFocus();
    expect(await within(layer).findByRole('tooltip')).toHaveTextContent('com_ui_pr_open_in_github');
    layer.remove();
  });

  it('names a GitLab merge request the way GitLab does and links to GitLab', () => {
    const mr = {
      ...pr,
      provider: 'gitlab' as const,
      url: 'https://gitlab.com/g/r/-/merge_requests/7',
    };
    render(<PullRequestCard pullRequest={mr} />);
    expect(screen.getByText('com_ui_pr_label_gitlab:7')).toBeInTheDocument();
    const link = screen.getByTestId('pull-request-github-link');
    expect(link).toHaveAccessibleName('com_ui_pr_open_in_gitlab');
    expect(link).toHaveAttribute('href', mr.url);
    expect(link.querySelector('svg')).toHaveClass('lucide-gitlab');
  });

  it('links a Bitbucket pull request to Bitbucket', () => {
    render(<PullRequestCard pullRequest={{ ...pr, provider: 'bitbucket' }} />);
    expect(screen.getByText('com_ui_pr_label:7')).toBeInTheDocument();
    expect(screen.getByTestId('pull-request-github-link')).toHaveAccessibleName(
      'com_ui_pr_open_in_bitbucket',
    );
  });

  it('treats a pull request without a provider, from an older server, as GitHub', () => {
    render(<PullRequestCard pullRequest={pr} />);
    expect(screen.getByTestId('pull-request-github-link')).toHaveAccessibleName(
      'com_ui_pr_open_in_github',
    );
  });

  it('colors added lines and removed lines with their own roles and names them for a screen reader', () => {
    render(<PullRequestCard pullRequest={pr} />);
    expect(screen.getByText('+12')).toHaveClass('text-status-success');
    expect(screen.getByText('-3')).toHaveClass('text-status-error');
    expect(screen.getByLabelText('com_ui_pr_additions:12')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_pr_deletions:3')).toBeInTheDocument();
  });

  it('does not show a refresh warning by default', () => {
    render(<PullRequestCard pullRequest={pr} />);
    expect(screen.queryByText('com_ui_pr_refresh_failed')).not.toBeInTheDocument();
  });

  it('announces a failed refresh and retries on request', async () => {
    const onRetry = jest.fn();
    render(
      <PullRequestCard
        pullRequest={pr}
        failure={{ error: new Error('500'), isRetrying: false, retry: onRetry, stale: true }}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_pr_refresh_failed');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('omits retry on 403 and 404 refresh failures', () => {
    const onRetry = jest.fn();
    const { rerender } = render(
      <PullRequestCard
        pullRequest={pr}
        failure={{ error: { status: 403 }, isRetrying: false, retry: onRetry, stale: true }}
      />,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();

    rerender(
      <PullRequestCard
        pullRequest={pr}
        failure={{ error: { status: 404 }, isRetrying: false, retry: onRetry, stale: true }}
      />,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  it('keeps the card busy and shows the refresh hint after a manual retry fails', () => {
    render(
      <PullRequestCard
        pullRequest={pr}
        failure={{
          error: new Error('500'),
          isRetrying: true,
          retry: jest.fn(),
          stale: true,
          manualRetryFailed: true,
        }}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_pr_refresh_failed');
    expect(screen.getByRole('alert')).toHaveTextContent('Try refreshing the page');
    expect(screen.getByRole('button')).toHaveAttribute('aria-busy', 'true');
  });
});
