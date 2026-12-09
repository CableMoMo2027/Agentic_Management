import { useMemo } from 'react';
import type { LocalTreeEntry } from '../editor-client.js';

interface WorktreeNode {
  readonly name: string;
  readonly path: string;
  readonly children: Map<string, WorktreeNode>;
  file?: LocalTreeEntry;
}

function buildWorktree(entries: readonly LocalTreeEntry[]) {
  const root = new Map<string, WorktreeNode>();
  for (const entry of entries) {
    let siblings = root;
    let path = '';
    const segments = entry.relativePath.split('/');
    for (const [index, name] of segments.entries()) {
      path = path ? `${path}/${name}` : name;
      let node = siblings.get(name);
      if (!node) {
        node = { name, path, children: new Map() };
        siblings.set(name, node);
      }
      if (index === segments.length - 1 && entry.kind === 'file') {
        node.file = entry;
      }
      siblings = node.children;
    }
  }
  return root;
}

interface ExplorerSelection {
  readonly activePath: string | undefined;
  readonly onOpenFile: (entry: LocalTreeEntry) => void;
}

function ExplorerBranch({
  nodes,
  activePath,
  onOpenFile,
}: ExplorerSelection & { readonly nodes: Map<string, WorktreeNode> }) {
  const sorted = [...nodes.values()].sort(
    (a, b) => Number(Boolean(a.file)) - Number(Boolean(b.file)) || a.name.localeCompare(b.name),
  );
  return (
    <ul className="ew-explorer-branch">
      {sorted.map(({ file, name, path, children }) => (
        <li key={path}>
          {file ? (
            <button
              type="button"
              className="ew-explorer-file"
              aria-current={path === activePath ? 'true' : undefined}
              title={path}
              onClick={() => onOpenFile(file)}
            >
              <span className="ew-file-icon" aria-hidden="true" />
              <span className="ew-explorer-name">{name}</span>
            </button>
          ) : (
            <details>
              <summary title={path}>
                <span className="ew-explorer-name">{name}</span>
              </summary>
              <ExplorerBranch nodes={children} activePath={activePath} onOpenFile={onOpenFile} />
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}

export function WorktreeExplorer({
  entries,
  activePath,
  onOpenFile,
}: ExplorerSelection & { readonly entries: readonly LocalTreeEntry[] }) {
  const nodes = useMemo(() => buildWorktree(entries), [entries]);
  return (
    <section className="ew-explorer" aria-label="File Explorer">
      <h2 className="ew-heading">Explorer</h2>
      {nodes.size > 0 ? (
        <ExplorerBranch nodes={nodes} activePath={activePath} onOpenFile={onOpenFile} />
      ) : (
        <p className="ew-muted">No files loaded.</p>
      )}
    </section>
  );
}
