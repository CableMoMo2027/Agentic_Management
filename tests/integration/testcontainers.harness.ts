import { GenericContainer, type StartedTestContainer } from 'testcontainers';

/**
 * Testcontainers harness baseline (P00-02).
 * Provides an explicit, fail-closed container launcher for isolated Postgres/Supabase integration tests.
 * Never fabricates results when Docker is unavailable.
 */
export interface EphemeralContainerSpec {
  readonly image: string;
  readonly exposedPorts: readonly number[];
  readonly env?: Readonly<Record<string, string>>;
}

export async function startEphemeralContainer(
  spec: EphemeralContainerSpec,
): Promise<StartedTestContainer> {
  let builder = new GenericContainer(spec.image).withExposedPorts(...spec.exposedPorts);
  if (spec.env) {
    builder = builder.withEnvironment({ ...spec.env });
  }
  return builder.start();
}
