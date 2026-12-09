import { expect, test } from '@playwright/test';

test.use(process.platform === 'win32' ? { channel: 'msedge' } : {});

const webUrl = 'http://127.0.0.1:3000';
test.beforeEach(async ({ page }) => {
  await page.route('**/repository', (route) =>
    route.fulfill({
      json: { binding: null, repositories: [] },
      headers: { 'access-control-allow-origin': webUrl },
    }),
  );
});
const markedAt = '2026-12-09T00:00:00Z';
const ids = {
  owner: '00000000-0000-4000-8000-000000000010',
  firstWorkspace: '00000000-0000-4000-8000-000000000110',
  secondWorkspace: '00000000-0000-4000-8000-000000000111',
  project: '00000000-0000-4000-8000-000000000200',
  fakeWorkspace: '00000000-0000-4000-8000-000000000999',
};
const pairing = new URLSearchParams({
  token: 'catalog-fixture-token',
  grant: 'catalog-fixture-device',
  workspaceId: ids.fakeWorkspace,
  projectId: ids.fakeWorkspace,
  taskId: ids.fakeWorkspace,
});
const fixtureWorkspace = (id: string, name: string) => ({
  id,
  name,
  ownerId: ids.owner,
  kind: 'personal',
  createdAt: markedAt,
});
const result = (items: readonly unknown[]) => ({ items, nextCursor: null });
const failure = {
  type: 'urn:agentic:problem:api-unavailable',
  title: 'Core API is unavailable',
  status: 503,
  category: 'transient',
  code: 'CORE_API_UNAVAILABLE',
  correlationId: ids.owner,
  retriable: true,
};

test('selects authorized workspace and project data without using pairing metadata as catalog data', async ({
  page,
}) => {
  const requested: string[] = [];
  await page.route('**/api/catalog**', async (route) => {
    const request = route.request();
    expect(request.headers().authorization).toBe('Bearer catalog-fixture-token');
    const url = new URL(request.url());
    const workspaceId = url.searchParams.get('workspaceId');
    const projectId = url.searchParams.get('projectId');
    if (workspaceId || projectId) requested.push(workspaceId ?? projectId ?? '');
    if (projectId || workspaceId === ids.secondWorkspace) {
      await route.fulfill({ json: result([]) });
    } else if (workspaceId) {
      await route.fulfill({
        json: result([
          {
            id: ids.project,
            workspaceId,
            name: 'Authorized Project',
            hasRepository: true,
            revision: 0,
            createdAt: markedAt,
          },
        ]),
      });
    } else {
      await route.fulfill({
        json: result([
          fixtureWorkspace(ids.firstWorkspace, 'Authorized Workspace'),
          fixtureWorkspace(ids.secondWorkspace, 'Empty Workspace'),
        ]),
      });
    }
  });
  await page.goto(`${webUrl}/#${pairing}`);
  await expect(page.getByLabel('Workspace', { exact: true })).toHaveValue(ids.firstWorkspace);
  await expect(page.getByLabel('Project', { exact: true })).toHaveValue(ids.project);
  await expect(page.getByText('No tasks available in this project.')).toBeVisible();
  await page.getByLabel('Workspace', { exact: true }).selectOption(ids.secondWorkspace);
  await expect(page.getByText('No projects available in this workspace.')).toBeVisible();
  await expect(page.getByRole('option', { name: 'Authorized Project' })).toHaveCount(0);
  expect(requested).toEqual(
    expect.arrayContaining([ids.firstWorkspace, ids.secondWorkspace, ids.project]),
  );
  expect(requested).not.toContain(ids.fakeWorkspace);
});

test('shows loading and retries an unavailable catalog without inventing workspace records', async ({
  page,
}) => {
  let releaseRequest: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => {
    releaseRequest = resolve;
  });
  let shouldFail = true;
  await page.route('**/api/catalog**', async (route) => {
    await pending;
    if (shouldFail) {
      await route.fulfill({ status: 503, json: failure });
    } else {
      await route.fulfill({ json: result([]) });
    }
  });
  try {
    await page.goto(`${webUrl}/#${pairing}`);
    await expect(page.getByText('Loading engineering catalog...')).toBeVisible();
    releaseRequest();
    await expect(page.getByText('Core API is unavailable')).toBeVisible();
    await expect(page.getByTestId('engineering-workspace')).toHaveCount(0);
    shouldFail = false;
    await page.getByRole('button', { name: 'Retry catalog' }).click();
    await expect(page.getByText('No workspaces available to this account.')).toBeVisible();
  } finally {
    releaseRequest();
  }
});

test('expired Core API authorization clears the catalog and returns to pairing', async ({
  page,
}) => {
  await page.route('**/api/catalog**', (route) => route.fulfill({ status: 401 }));
  await page.goto(`${webUrl}/#${pairing}`);
  await expect(page.getByText(/Pairing was rejected or expired/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pair Local Runner' })).toBeVisible();
  await expect(page.getByLabel('Workspace', { exact: true })).toBeDisabled();
  await expect(page.getByTestId('engineering-workspace')).toHaveCount(0);
});
