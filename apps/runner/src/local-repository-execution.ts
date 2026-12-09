import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  type LocalModelOperatorConfig,
  LocalModelOperatorConfigSchema,
  type LocalModelRepositoryScope,
  LocalRepositoryRegistrySchema,
} from '@agentic-management/contracts';
import {
  and,
  type DbActorContext,
  type EngDatabase,
  type EngTransaction,
  eq,
  isNull,
  projects,
  sql,
  withActorTransaction,
} from '@agentic-management/database';
import type { Logger } from '@agentic-management/observability';
import { RunnerProblemError } from './errors.js';
import { isLocalRepositoryRoot } from './git-worktree.js';
import { LocalTaskExecution } from './local-task-execution.js';

interface RepositoryEntry {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly localModelScope?: LocalModelRepositoryScope;
}

export interface LocalRepositoryExecutionOptions {
  readonly ownerId: string;
  readonly entries: readonly RepositoryEntry[];
  readonly worktreesRoot: string;
  readonly gitConfigFile: string;
  readonly localModelConfig?: unknown;
}

function unavailable() {
  return new RunnerProblemError({
    type: 'urn:agentic:problem:repository-unavailable',
    title: 'Repository or project is unavailable to this owner',
    status: 404,
    category: 'security',
    code: 'REPOSITORY_UNAVAILABLE',
    retriable: false,
  });
}

export class LocalRepositoryExecution {
  private readonly entries = new Map<string, RepositoryEntry & { ref: string }>();
  private readonly executors = new Map<string, LocalTaskExecution>();
  private readonly localModelConfig: LocalModelOperatorConfig | undefined;
  private closed = false;

  constructor(
    private readonly db: EngDatabase,
    private readonly options: LocalRepositoryExecutionOptions,
    private readonly logger: Logger,
  ) {
    if (options.localModelConfig !== undefined) {
      const config = LocalModelOperatorConfigSchema.safeParse(options.localModelConfig);
      if (config.success) {
        this.localModelConfig = config.data;
      } else {
        this.logger.warn('Local model disabled: expected verified offline inference configuration');
      }
    }
    for (const entry of LocalRepositoryRegistrySchema.parse(options.entries)) {
      if (!isAbsolute(entry.path) || /^[\\/]{2}/.test(entry.path) || this.entries.has(entry.id)) {
        throw new Error('Repository registry requires unique IDs and absolute local paths');
      }
      const path = realpathSync(entry.path);
      if (/^[\\/]{2}/.test(path) || !lstatSync(path).isDirectory()) {
        throw new Error('Repository registry entries must resolve to local directories');
      }
      const fingerprint = createHash('sha256').update(path).digest('hex');
      this.entries.set(entry.id, {
        id: entry.id,
        name: entry.name,
        path,
        ref: `local-runner://${entry.id}/${fingerprint}`,
        ...(entry.localModelScope ? { localModelScope: entry.localModelScope } : {}),
      });
    }
  }

  private async project(tx: EngTransaction, projectId: string) {
    const [project] = await tx
      .select({ ref: projects.repoRef })
      .from(projects)
      .where(and(eq(projects.id, projectId), sql`eng.is_workspace_owner(${projects.workspaceId})`));
    if (!project) throw unavailable();
    return project;
  }

  async selection(actor: DbActorContext, projectId: string, repositoryId?: string) {
    if (this.closed || actor.principalId !== this.options.ownerId) throw unavailable();
    return withActorTransaction(this.db, actor, async (tx) => {
      let { ref } = await this.project(tx, projectId);
      if (repositoryId) {
        const entry = this.entries.get(repositoryId);
        if (!entry || !isLocalRepositoryRoot(entry.path)) throw unavailable();
        if (!ref) {
          await tx
            .update(projects)
            .set({ repoRef: entry.ref })
            .where(and(eq(projects.id, projectId), isNull(projects.repoRef)));
          ({ ref } = await this.project(tx, projectId));
        }
        if (ref !== entry.ref) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:repository-already-bound',
            title: 'This project already has a repository binding',
            status: 409,
            category: 'permanent',
            code: 'REPOSITORY_ALREADY_BOUND',
            retriable: false,
          });
        }
      }
      const binding = [...this.entries.values()].find((entry) => entry.ref === ref);
      return {
        binding: binding ? { id: binding.id, name: binding.name } : null,
        repositories: ref
          ? []
          : [...this.entries.values()]
              .filter((entry) => isLocalRepositoryRoot(entry.path))
              .map(({ id, name }) => ({ id, name })),
      };
    });
  }

  async executor(actor: DbActorContext, projectId: string) {
    if (this.closed || actor.principalId !== this.options.ownerId) throw unavailable();
    const { ref } = await withActorTransaction(this.db, actor, (tx) => this.project(tx, projectId));
    const entry = [...this.entries.values()].find((value) => value.ref === ref);
    if (this.closed || !entry) throw unavailable();
    let executor = this.executors.get(projectId);
    if (!executor) {
      executor = new LocalTaskExecution(
        this.db,
        {
          projectId,
          repoRoot: entry.path,
          worktreesRoot: join(this.options.worktreesRoot, projectId),
          gitConfigFile: this.options.gitConfigFile,
          sandboxedRepository: true,
          ...(this.localModelConfig && entry.localModelScope
            ? {
                localModel: { config: this.localModelConfig, scope: entry.localModelScope },
              }
            : {}),
        },
        this.logger,
      );
      this.executors.set(projectId, executor);
    }
    return executor;
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.executors.values()].map((executor) => executor.close()));
  }
}
