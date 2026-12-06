import { parseServerEnv } from '@agentic-management/config';
import { TaskStateSchema } from '@agentic-management/contracts';
import { DATABASE_SCHEMAS } from '@agentic-management/database';

export {
  type DeviceGrantPayload,
  type DeviceKeyPair,
  generateDeviceKeyPair,
  type RegisteredDevice,
  registerDevice,
  revokeDevice,
  signDeviceGrant,
  verifyDeviceGrant,
} from './device-trust.js';
export {
  createDurableTask,
  getDurableCheckpoint,
  getDurableCommand,
  listDurableTasks,
  type PersistedCheckpoint,
  persistRunCheckpoint,
  submitDurableCommand,
} from './durable-store.js';
export { RunnerProblemError } from './errors.js';
export { acquireOrRenewLease, type RunnerLease, transferLease } from './lease-manager.js';
export {
  type LocalRunnerServerOptions,
  type RunningLocalRunnerServer,
  startLocalRunnerServer,
} from './local-http.js';

export function describeRunnerRuntime() {
  const env = parseServerEnv(process.env);
  return {
    runtime: `node-${process.version}`,
    mode: env.DEPLOYMENT_MODE,
    schemas: DATABASE_SCHEMAS,
    initialState: TaskStateSchema.parse('draft'),
  };
}
