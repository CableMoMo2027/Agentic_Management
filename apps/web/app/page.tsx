import { EngineeringEditor } from '../src/components/EngineeringEditor.js';

export default function HomePage() {
  return (
    <EngineeringEditor
      runnerBaseUrl="http://127.0.0.1:4100"
      accessToken={null}
      deviceGrant={null}
      workspaceId="local-preview"
      tasks={[
        {
          id: '00000000-0000-4000-8000-000000000001',
          title: 'Authorized Local Workspace Preview',
          state: 'implementing',
          revision: 1,
        },
      ]}
    />
  );
}
