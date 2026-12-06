import { AdaptiveWorkspaceShell } from '../src/components/AdaptiveWorkspaceShell.js';

export default function HomePage() {
  return (
    <AdaptiveWorkspaceShell
      runnerBaseUrl="http://127.0.0.1:4100"
      accessToken={null}
      deviceGrant={null}
      workspaces={[
        {
          id: '00000000-0000-4000-8000-000000000100',
          name: 'Local Engineering Workspace',
          tasks: [
            {
              id: '00000000-0000-4000-8000-000000000001',
              title: 'Authorized Local Workspace Preview',
              state: 'implementing',
              revision: 1,
            },
          ],
        },
      ]}
    />
  );
}
