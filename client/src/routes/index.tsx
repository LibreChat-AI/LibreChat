import { createBrowserRouter, matchRoutes, Navigate, Outlet } from 'react-router-dom';
import {
  Login,
  VerifyEmail,
  Registration,
  ResetPassword,
  TwoFactorScreen,
  TwoFactorSetupScreen,
  RequestPasswordReset,
} from '~/components/Auth';
import { OAuthSuccess, OAuthError } from '~/components/OAuth';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { importWithRecovery } from '~/lib/assets/lazy';
import RouteErrorBoundary from './RouteErrorBoundary';
import { stage } from '~/components/Events/pending';
import SettingsRedirect from './SettingsRedirect';
import ChannelLinkRoute from './ChannelLinkRoute';
import StartupLayout from './Layouts/Startup';
import { codeSetupRoute } from './CodeSetup';
import LoginLayout from './Layouts/Login';
import dashboardRoutes from './Dashboard';
import WithRum from '~/lib/rum/WithRum';
import ShareEntry from './ShareEntry';
import ChatRoute from './ChatRoute';
import Moved from './Moved';
import Root from './Root';

const AuthLayout = () => (
  <AuthContextProvider>
    <WithRum>
      <Outlet />
    </WithRum>
  </AuthContextProvider>
);

const loadInlinePromptsView = () =>
  importWithRecovery(() => import('./Prompts')).then((m) => ({
    Component: m.default,
  }));

const loadSkillsView = () =>
  importWithRecovery(() => import('./Skills')).then((m) => ({
    Component: m.default,
  }));

const loadWorkspace = () =>
  importWithRecovery(() => import('~/components/Workspace/Workspace')).then((m) => ({
    Component: m.default,
  }));

/** Insights is a sidebar section, so its page is the workspace's; the old address opens the
 *  page, or the panel beside the chat. */
const loadInsightsLink = () =>
  importWithRecovery(() => import('./InsightsLink')).then((m) => ({
    Component: m.default,
  }));

const loadProjectsView = () =>
  importWithRecovery(() => import('~/components/Projects')).then((m) => ({
    Component: m.ProjectsRoute,
  }));

const loadProjectWorkspace = () =>
  importWithRecovery(() => import('~/components/Projects')).then((m) => ({
    Component: m.ProjectWorkspaceRoute,
  }));

const loadProjectChat = () =>
  importWithRecovery(() => import('./ProjectChatRoute')).then((m) => ({ Component: m.default }));

/** These render messages (search results and reviewed conversations) or the agent marketplace,
 *  none of which a fresh chat shows, so they load when first visited; `ShareEntry` does the
 *  same for shared links. */
const loadResponseReview = () =>
  importWithRecovery(() => import('./ResponseReviewRoute')).then((m) => ({
    Component: m.default,
  }));

/** Where a provider returns after an install; nothing of it is needed until someone connects. */
const loadEventsConnect = () =>
  importWithRecovery(() => import('./EventsConnect')).then((m) => ({ Component: m.default }));

/** Everything that runs an agent unattended: schedules and event subscriptions together. */
const loadAutomations = () =>
  importWithRecovery(() => import('./Automations')).then((m) => ({ Component: m.default }));
const loadEventsRedirect = () =>
  importWithRecovery(() => import('./Automations')).then((m) => ({
    Component: m.EventsRedirect,
  }));

const loadArtifact = () =>
  importWithRecovery(() => import('./Artifact')).then((m) => ({ Component: m.default }));

const loadLibrary = () =>
  importWithRecovery(() => import('~/components/Exhibit/library/Gate')).then((m) => ({
    Component: m.default,
  }));

const loadSearch = () =>
  importWithRecovery(() => import('./Search')).then((m) => ({ Component: m.default }));

/** Chooses between Marketplace v2 and the v1 page by the startup flag, so every
 *  `/workspace/marketplace` address has one owner. */
const loadMarketplace = () =>
  importWithRecovery(() => import('./MarketplaceV2')).then((m) => ({ Component: m.default }));

const baseEl = document.querySelector('base');
const baseHref = baseEl?.getAttribute('href') || '/';

const eventsConnectPath = 'events/connect/:provider?';
if (window.location.search || window.location.hash) {
  const [match] =
    matchRoutes([{ path: eventsConnectPath }], window.location.pathname, baseHref) ?? [];
  if (match != null) {
    stage(match.params.provider);
  }
}

export const router = createBrowserRouter(
  [
    {
      path: 'responses/:responseId/review',
      lazy: loadResponseReview,
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: eventsConnectPath,
      lazy: loadEventsConnect,
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'events',
      lazy: loadEventsRedirect,
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'channels/discord/install/resume',
      lazy: () =>
        importWithRecovery(() => import('./DiscordInstall')).then((m) => ({
          Component: m.default,
        })),
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'channels/discord/result',
      lazy: () =>
        importWithRecovery(() => import('./DiscordResult')).then((m) => ({ Component: m.default })),
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'channels/link',
      element: <ChannelLinkRoute />,
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'channels/link/result',
      lazy: () =>
        importWithRecovery(() => import('./ChannelLinkResult')).then((m) => ({
          Component: m.default,
        })),
      errorElement: <RouteErrorBoundary />,
    },
    {
      /** A public link of an artifact. Outside sign-in, like a shared chat. */
      path: 'share/artifact/:linkId',
      lazy: () =>
        importWithRecovery(() => import('~/components/Exhibit/public/Page')).then((m) => ({
          Component: m.default,
        })),
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'share/:shareId',
      element: <ShareEntry />,
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'oauth',
      errorElement: <RouteErrorBoundary />,
      children: [
        {
          path: 'success',
          element: <OAuthSuccess />,
        },
        {
          path: 'error',
          element: <OAuthError />,
        },
      ],
    },
    {
      path: '/',
      element: <StartupLayout />,
      errorElement: <RouteErrorBoundary />,
      children: [
        {
          path: 'register',
          element: <Registration />,
        },
        {
          path: 'forgot-password',
          element: <RequestPasswordReset />,
        },
        {
          path: 'reset-password',
          element: <ResetPassword />,
        },
      ],
    },
    {
      path: 'verify',
      element: <VerifyEmail />,
      errorElement: <RouteErrorBoundary />,
    },
    {
      element: <AuthLayout />,
      errorElement: <RouteErrorBoundary />,
      children: [
        {
          errorElement: <RouteErrorBoundary />,
          children: [
            {
              path: '/',
              element: <LoginLayout />,
              children: [
                {
                  path: 'login',
                  element: <Login />,
                },
                {
                  path: 'login/2fa',
                  element: <TwoFactorScreen />,
                },
                {
                  path: 'login/2fa/setup',
                  element: <TwoFactorSetupScreen />,
                },
              ],
            },
            dashboardRoutes,
            codeSetupRoute,
            {
              /** Fills the window like a shared link, so it sits outside the app's layout. */
              path: 'workspace/projects/:projectId/chats/:chatId',
              lazy: loadProjectChat,
            },
            {
              path: 'background-sign-in',
              lazy: () =>
                importWithRecovery(() => import('./BackgroundSignInRoute')).then((m) => ({
                  Component: m.default,
                })),
            },
            {
              path: '/',
              element: <Root />,
              children: [
                {
                  index: true,
                  element: <Navigate to="/c/new" replace={true} />,
                },
                {
                  path: 'c/:conversationId?',
                  element: <ChatRoute />,
                },
                {
                  path: 'search',
                  lazy: loadSearch,
                },
                {
                  path: 'a/:artifactId',
                  lazy: loadArtifact,
                },
                {
                  path: 'workspace/artifacts',
                  lazy: loadLibrary,
                },
                {
                  path: 'workspace/projects',
                  lazy: loadProjectsView,
                },
                {
                  path: 'workspace/projects/:projectId',
                  lazy: loadProjectWorkspace,
                },
                {
                  path: 'workspace/automations/activity',
                  lazy: loadAutomations,
                },
                {
                  path: 'workspace/marketplace',
                  lazy: loadMarketplace,
                },
                {
                  path: 'workspace/marketplace/l/:slug',
                  lazy: loadMarketplace,
                },
                {
                  path: 'workspace/marketplace/v2',
                  element: <Moved to="/workspace/marketplace" />,
                },
                {
                  path: 'workspace/marketplace/v2/l/:slug',
                  element: <Moved to="/workspace/marketplace/l/:slug" />,
                },
                {
                  path: 'workspace/marketplace/v2/review',
                  element: <Moved to="/workspace/marketplace/review" />,
                },
                {
                  path: 'workspace/marketplace/:category',
                  lazy: loadMarketplace,
                },
                {
                  path: 'settings/connections',
                  element: <SettingsRedirect connections />,
                },
                {
                  path: 'workspace/memories',
                  element: <SettingsRedirect />,
                },
                {
                  path: 'workspace/:section',
                  lazy: loadWorkspace,
                },
                {
                  path: 'prompts',
                  element: <Navigate to="/c/new" replace={true} />,
                },
                {
                  path: 'prompts/new',
                  lazy: loadInlinePromptsView,
                },
                {
                  path: 'prompts/:promptId',
                  lazy: loadInlinePromptsView,
                },
                {
                  path: 'skills',
                  lazy: loadSkillsView,
                },
                {
                  path: 'insights',
                  lazy: loadInsightsLink,
                },
                {
                  path: 'automations',
                  element: <Moved to="/workspace/automations/activity" />,
                },
                {
                  path: 'skills/new',
                  lazy: loadSkillsView,
                },
                {
                  path: 'skills/:skillId',
                  lazy: loadSkillsView,
                },
                {
                  path: 'skills/:skillId/edit',
                  lazy: loadSkillsView,
                },
                {
                  path: 'projects',
                  element: <Moved to="/workspace/projects" />,
                },
                {
                  path: 'projects/:projectId',
                  element: <Moved to="/workspace/projects/:projectId" />,
                },
                {
                  path: 'agents',
                  element: <Moved to="/workspace/marketplace" />,
                },
                {
                  path: 'agents/:category',
                  element: <Moved to="/workspace/marketplace/:category" />,
                },
              ],
            },
          ],
        },
      ],
    },
  ],
  { basename: baseHref },
);
