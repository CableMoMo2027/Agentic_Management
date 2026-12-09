import { AdaptiveWorkspaceShell } from '../src/components/AdaptiveWorkspaceShell.js';

export default function HomePage() {
  return (
    <AdaptiveWorkspaceShell
      runnerBaseUrl={process.env.AGENTIC_DEV_RUNNER_URL ?? 'http://127.0.0.1:4100'}
      officeServerUrl={process.env.AGENTIC_DEV_OFFICE_URL ?? 'http://127.0.0.1:4200'}
      officeId="office-local-dev"
      accessToken={null}
      deviceGrant={null}
      localTaskId={process.env.AGENTIC_DEV_TASK_ID ?? null}
      executionFixtureProjectId={process.env.AGENTIC_DEV_EXECUTION_PROJECT_ID ?? null}
      repositorySelectionEnabled={process.env.AGENTIC_DEV_REPOSITORY_SELECTION === '1'}
    />
  );
}
