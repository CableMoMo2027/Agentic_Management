import { AdaptiveWorkspaceShell } from '../src/components/AdaptiveWorkspaceShell.js';

export default function HomePage() {
  return (
    <AdaptiveWorkspaceShell
      runnerBaseUrl="http://127.0.0.1:4100"
      officeServerUrl="http://127.0.0.1:4200"
      officeId="office-local-dev"
      accessToken={null}
      deviceGrant={null}
      workspaces={[
        {
          id: '00000000-0000-4000-8000-000000000100',
          projectId: '00000000-0000-4000-8000-000000000200',
          name: 'Local Engineering Workspace',
          tasks: [
            {
              id: '00000000-0000-4000-8000-000000000001',
              projectId: '00000000-0000-4000-8000-000000000200',
              title: 'Authorized Local Workspace Preview',
              state: 'implementing',
              revision: 1,
              interactiveGrant: 'read_only',
            },
          ],
        },
      ]}
    />
  );
}
