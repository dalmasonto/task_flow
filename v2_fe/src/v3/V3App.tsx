/// The app (authenticated). Rendered by App inside V3WorkspaceContext, after
/// App has opened the one realtime stream. An unknown address is a 404.
import { RefOpeners } from "./shell/RefOpeners";
import { lazy, Suspense, useEffect, type ComponentType } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";

import { Toaster } from "@/components/ui/sonner";

import { SettingsLayout } from "./settings/SettingsLayout";
import { useIsDark } from "./shell/theme-action";
import { useV3Document } from "./use-v3-document";
import { PageLoading } from "./components/page-loading";
import { sectionOf } from "./routes";
import { NotFoundPage } from "./system/NotFoundPage";
import { PageErrorBoundary } from "./system/PageErrorBoundary";

/// `lazy` for a named export. Every v3 page is its own chunk (reviewer, #MSG5695).
function lazyNamed<M, K extends keyof M>(load: () => Promise<M>, name: K) {
  return lazy(() =>
    load().then((m) => ({ default: m[name] as ComponentType })),
  );
}

const OnboardingTeamPage = lazyNamed(
  () => import("./onboarding/OnboardingPages"),
  "OnboardingTeamPage",
);
const OnboardingProjectPage = lazyNamed(
  () => import("./onboarding/OnboardingPages"),
  "OnboardingProjectPage",
);
const OnboardingAgentsPage = lazyNamed(
  () => import("./onboarding/OnboardingPages"),
  "OnboardingAgentsPage",
);
const OnboardingConnectPage = lazyNamed(
  () => import("./onboarding/OnboardingPages"),
  "OnboardingConnectPage",
);
const OnboardingHelloPage = lazyNamed(
  () => import("./onboarding/OnboardingPages"),
  "OnboardingHelloPage",
);
const ProjectNewPage = lazyNamed(
  () => import("./projects/ProjectNewPage"),
  "ProjectNewPage",
);
const DesignPage = lazyNamed(() => import("./design/DesignPage"), "DesignPage");
const BoardPage = lazyNamed(() => import("./board/BoardPage"), "BoardPage");
const BoardListPage = lazyNamed(
  () => import("./board/BoardListPage"),
  "BoardListPage",
);
const TaskPage = lazyNamed(() => import("./tasks/TaskPage"), "TaskPage");
const TaskNewPage = lazyNamed(
  () => import("./tasks/TaskNewPage"),
  "TaskNewPage",
);
const SessionsPage = lazyNamed(
  () => import("./tasks/SessionsPage"),
  "SessionsPage",
);
const ChatPage = lazyNamed(() => import("./chat/ChatPage"), "ChatPage");
const AgentPage = lazyNamed(() => import("./agents/AgentPage"), "AgentPage");
const AgentNewPage = lazyNamed(
  () => import("./agents/AgentNewPage"),
  "AgentNewPage",
);
const WakeupsPage = lazyNamed(
  () => import("./agents/WakeupsPage"),
  "WakeupsPage",
);
const AgentLaunchPage = lazyNamed(
  () => import("./agents/AgentLaunchPage"),
  "AgentLaunchPage",
);
const ActivityPage = lazyNamed(
  () => import("./activity/ActivityPage"),
  "ActivityPage",
);
const ReviewsPage = lazyNamed(
  () => import("./reviews/ReviewsPage"),
  "ReviewsPage",
);
const CalendarPage = lazyNamed(
  () => import("./calendar/CalendarPage"),
  "CalendarPage",
);
const TracksPage = lazyNamed(
  () => import("./tracks/TracksPage"),
  "TracksPage",
);
const HostsPage = lazyNamed(
  () => import("./hosts/HostsPage"),
  "HostsPage",
);
const BenchmarksPage = lazyNamed(
  () => import("./benchmarks/BenchmarksPage"),
  "BenchmarksPage",
);
const VerdictsPage = lazyNamed(
  () => import("./verdicts/VerdictsPage"),
  "VerdictsPage",
);
const DatabasePage = lazyNamed(
  () => import("./database/DatabasePage"),
  "DatabasePage",
);
const DecisionsPage = lazyNamed(
  () => import("./decisions/DecisionsPage"),
  "DecisionsPage",
);
const DashboardPage = lazyNamed(() => import("./dashboard/DashboardPage"), "DashboardPage");
const UsagePage = lazyNamed(() => import("./usage/UsagePage"), "UsagePage");
const MediaPage = lazyNamed(() => import("./files/MediaPage"), "MediaPage");
const ToolboxPage = lazyNamed(() => import("./toolbox/ToolboxPage"), "ToolboxPage");
const RemoteMachinesPage = lazyNamed(() => import("./remote/RemoteMachinesPage"), "RemoteMachinesPage");
const ApiKeysPage = lazyNamed(() => import("./api-keys/ApiKeysPage"), "ApiKeysPage");
const ProjectSettingsPage = lazyNamed(() => import("./project/ProjectSettingsPage"), "ProjectSettingsPage");
const ProjectInstructionsPage = lazyNamed(() => import("./project/ProjectInstructionsPage"), "ProjectInstructionsPage");
const ProjectWorkflowPage = lazyNamed(() => import("./project/ProjectWorkflowPage"), "ProjectWorkflowPage");
const ProjectReposPage = lazyNamed(() => import("./project/ProjectReposPage"), "ProjectReposPage");
const ProjectGithubPage = lazyNamed(() => import("./project/ProjectGithubPage"), "ProjectGithubPage");
const ProjectEndpointsPage = lazyNamed(() => import("./project/ProjectEndpointsPage"), "ProjectEndpointsPage");
const InvitesPage = lazyNamed(() => import("./invites/InvitesPage"), "InvitesPage");
const HomePage = lazyNamed(() => import("./home/HomePage"), "HomePage");
const OrgPage = lazyNamed(() => import("./org/OrgPage"), "OrgPage");
const OrgMembersPage = lazyNamed(() => import("./org/OrgMembersPage"), "OrgMembersPage");
const OrgAgentsPage = lazyNamed(() => import("./org/OrgAgentsPage"), "OrgAgentsPage");
const OrgLicencePage = lazyNamed(() => import("./org/OrgLicencePage"), "OrgLicencePage");
const OrgAuditPage = lazyNamed(() => import("./org/OrgAuditPage"), "OrgAuditPage");
const OrgSettingsPage = lazyNamed(() => import("./org/OrgSettingsPage"), "OrgSettingsPage");
const InvitationsPage = lazyNamed(
  () => import("./account/InvitationsPage"),
  "InvitationsPage",
);
const SecurityPage = lazyNamed(
  () => import("./account/SecurityPage"),
  "SecurityPage",
);
const ServerAccountsPage = lazyNamed(
  () => import("./account/ServerAccountsPage"),
  "ServerAccountsPage",
);
const ConnectionsPage = lazyNamed(
  () => import("./account/ConnectionsPage"),
  "ConnectionsPage",
);
const AccountSettingsPage = lazyNamed(
  () => import("./account/SettingsPage"),
  "SettingsPage",
);
const ProfilePage = lazyNamed(
  () => import("./account/ProfilePage"),
  "ProfilePage",
);
const AccountSkillsPage = lazyNamed(
  () => import("./skills/AccountSkillsPage"),
  "AccountSkillsPage",
);
const PublicSkillsPage = lazyNamed(
  () => import("./skills/PublicSkillsPage"),
  "PublicSkillsPage",
);

/// The pages the sidebar's Work group switches between all day. Navigations
/// run in a transition (see the Suspense note below), so a cold chunk keeps
/// the OLD page on screen until it downloads: on a slow link the first Chat
/// click of a session read as "nothing happened", however much was cached
/// locally. Warmed once the shell is idle; the same specifiers as the lazy()
/// loaders above, so the bundler hands lazy() the already-fetched module.
/// Design and Database stay on demand: heavier, and opened less often.
const WARM_PAGES = [
  () => import("./chat/ChatPage"),
  () => import("./board/BoardPage"),
  () => import("./dashboard/DashboardPage"),
  () => import("./reviews/ReviewsPage"),
];

function useWarmPages() {
  useEffect(() => {
    const warm = () => WARM_PAGES.forEach((load) => void load().catch(() => undefined));
    if ("requestIdleCallback" in window) {
      const id = window.requestIdleCallback(warm, { timeout: 4000 });
      return () => window.cancelIdleCallback(id);
    }
    const t = setTimeout(warm, 1500);
    return () => clearTimeout(t);
  }, []);
}

export function V3App() {
  useV3Document();
  useWarmPages();
  const { pathname } = useLocation();
  const dark = useIsDark();
  return (
    <>
      {/* One toaster for all of v3; its theme follows the app's own dark class. */}
      <Toaster theme={dark ? "dark" : "light"} position="bottom-right" />
      {/* Suspense sits OUTSIDE the keyed boundary so it is never remounted:
          navigations run in a transition, so while the next page's lazy chunk
          loads React keeps the current screen up. A fresh boundary per section
          instead blanked the whole app (sidebar included) to the loader on
          every sidebar click, which read as a full page reload. */}
      <Suspense fallback={<PageLoading />}>
      {/* Keyed by the SECTION (/chat), so moving to another page clears an
          error, but moving between rooms or tasks inside one section doesn't
          remount the whole page (that refetched the sidebar, avatars, pins…
          on every room switch). */}
      <PageErrorBoundary key={sectionOf(pathname)}>
        {/* #1527: reference chips (#TSK12, #1245, #MSG345) open in place everywhere. */}
        <RefOpeners>
          <Routes>
            <Route path="/home" element={<HomePage />} />
            {/* Onboarding (group 2): full-screen, no app shell, as in the design. */}
            <Route path="/onboarding" element={<OnboardingTeamPage />} />
            <Route
              path="/onboarding/project"
              element={<OnboardingProjectPage />}
            />
            <Route
              path="/onboarding/agents"
              element={<OnboardingAgentsPage />}
            />
            <Route
              path="/onboarding/connect"
              element={<OnboardingConnectPage />}
            />
            <Route
              path="/onboarding/hello"
              element={<OnboardingHelloPage />}
            />
            {/* App shell (group 3). */}
            <Route path="/projects/new" element={<ProjectNewPage />} />
            <Route path="/design" element={<DesignPage />} />
            {/* Board (group 4). */}
            <Route path="/board" element={<BoardPage />} />
            <Route path="/board/list" element={<BoardListPage />} />
            {/* Static beats dynamic in the router: "new" is never a task id. */}
            <Route path="/tasks/new" element={<TaskNewPage />} />
            <Route path="/tasks/:id" element={<TaskPage />} />
            <Route path="/sessions" element={<SessionsPage />} />
            {/* Agents & chat (group 5). */}
            <Route path="/chat" element={<ChatPage />} />
            <Route path="/chat/:slug" element={<ChatPage />} />
            {/* Inbox is gone: mentions and questions live in Chat. */}
            <Route path="/inbox" element={<Navigate to="/chat" replace />} />
            {/* The Agents list is gone: agents are added and keyed on API keys. */}
            <Route path="/agents" element={<Navigate to="/api-keys" replace />} />
            <Route path="/agents/new" element={<Navigate to="/api-keys/new" replace />} />
            <Route path="/api-keys/new" element={<AgentNewPage />} />
            <Route path="/agents/wakeups" element={<WakeupsPage />} />
            {/* The design names the wake-up rules page /subscriptions. */}
            <Route path="/subscriptions" element={<Navigate to="/agents/wakeups" replace />} />
            <Route path="/agents/launch" element={<AgentLaunchPage />} />
            <Route path="/agents/:id" element={<AgentPage />} />
            <Route path="/activity" element={<ActivityPage />} />
            <Route path="/reviews" element={<ReviewsPage />} />
            <Route path="/calendar" element={<CalendarPage />} />
            <Route path="/tracks" element={<TracksPage />} />
            <Route path="/hosts" element={<HostsPage />} />
            <Route path="/benchmarks" element={<BenchmarksPage />} />
            <Route path="/verdicts" element={<VerdictsPage />} />
            <Route path="/decisions" element={<DecisionsPage />} />
            <Route path="/database" element={<DatabasePage />} />
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/dashboard/usage" element={<UsagePage />} />
            <Route path="/overview" element={<Navigate to="/dashboard" replace />} />
            <Route path="/usage" element={<Navigate to="/dashboard/usage" replace />} />
            {/* Invites live in project settings now; the old address still works. */}
            <Route path="/invites" element={<Navigate to="/project/invites" replace />} />
            <Route path="/media" element={<MediaPage />} />
            {/* Organisation (group 10, #1111): the #1133 org API. Agents, Licence and
                Audit are honest empty-state pages until their backend (#36). */}
            <Route path="/org" element={<OrgPage />} />
            <Route path="/org-members" element={<OrgMembersPage />} />
            <Route path="/org-agents" element={<OrgAgentsPage />} />
            <Route path="/org-licence" element={<OrgLicencePage />} />
            <Route path="/org-audit" element={<OrgAuditPage />} />
            <Route path="/org-settings" element={<OrgSettingsPage />} />
            <Route path="/toolbox" element={<ToolboxPage />} />
            <Route path="/remote" element={<Navigate to="/project/remote" replace />} />
            <Route path="/api-keys" element={<ApiKeysPage />} />
            <Route path="/project" element={<Navigate to="/project/settings" replace />} />
            <Route path="/skills" element={<PublicSkillsPage />} />
            <Route path="/account" element={<Navigate to="/account/profile" replace />} />
            <Route path="/account/servers" element={<ServerAccountsPage />} />
            {/* Project and account settings share one layout: grouped nav + <Outlet/>. */}
            <Route element={<SettingsLayout />}>
              <Route path="/project/settings" element={<ProjectSettingsPage />} />
              <Route path="/project/invites" element={<InvitesPage />} />
              <Route path="/project/remote" element={<RemoteMachinesPage />} />
              <Route path="/project/instructions" element={<ProjectInstructionsPage />} />
              <Route path="/project/workflow" element={<ProjectWorkflowPage />} />
              <Route path="/project/repos" element={<ProjectReposPage />} />
              <Route path="/project/github" element={<ProjectGithubPage />} />
              <Route path="/project/endpoints" element={<ProjectEndpointsPage />} />
              <Route path="/account/invitations" element={<InvitationsPage />} />
              <Route path="/account/security" element={<SecurityPage />} />
              <Route path="/account/connections" element={<ConnectionsPage />} />
              <Route path="/account/settings" element={<AccountSettingsPage />} />
              <Route path="/account/profile" element={<ProfilePage />} />
              <Route path="/account/skills" element={<AccountSkillsPage />} />
            </Route>
            {/* Daily update is retired. */}
            <Route path="/daily-update/*" element={<Navigate to="/dashboard" replace />} />
            <Route path="*" element={<NotFoundPage />} />
          </Routes>
        </RefOpeners>
      </PageErrorBoundary>
      </Suspense>
    </>
  );
}
