import { expect, type Page, test } from '@playwright/test';

// biome-ignore lint/suspicious/noUndeclaredEnvVars: Playwright is run directly against the candidate launcher.
const webUrl = process.env.AGENTIC_E2E_WEB_URL ?? 'http://127.0.0.1:3000';
const runnerUrl = 'http://127.0.0.1:4100';
test.use(process.platform === 'win32' ? { channel: 'msedge' } : {});

const token = 'fixture-pairing-token';
const grant = 'fixture-device-grant';
const fragment = new URLSearchParams({ token, grant });

async function changeFragment(page: Page, fragment: string) {
  await page.evaluate((value) => {
    const browser = globalThis as typeof globalThis & { location: { hash: string } };
    browser.location.hash = value;
  }, fragment);
}

async function interceptRunner(page: Page, denial?: { status: 401 | 403; code: string }) {
  const workspaceId = '00000000-0000-4000-8000-000000000100';
  const projectId = '00000000-0000-4000-8000-000000000200';
  const time = '2026-12-09T00:00:00Z';
  await page.route('**/api/catalog**', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    await route.fulfill({
      json: {
        items: params.has('projectId')
          ? [
              {
                id: '00000000-0000-4000-8000-000000000001',
                projectId,
                state: 'queued',
                revision: 0,
              },
            ]
          : params.has('workspaceId')
            ? [
                {
                  id: projectId,
                  workspaceId,
                  name: 'Fixture Project',
                  hasRepository: true,
                  revision: 0,
                  createdAt: time,
                },
              ]
            : [
                {
                  id: workspaceId,
                  ownerId: workspaceId,
                  kind: 'personal',
                  name: 'Fixture Workspace',
                  createdAt: time,
                },
              ],
        nextCursor: null,
      },
    });
  });
  const requests: string[] = [];
  const origin = new URL(webUrl).origin;
  await page.route(`${runnerUrl}/**`, async (route) => {
    const request = route.request();
    const headers = {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'authorization,x-device-grant',
      'access-control-allow-methods': 'GET,OPTIONS',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    const path = new URL(request.url()).pathname;
    requests.push(path.slice(path.lastIndexOf('/') + 1));
    const authenticated =
      request.headers().authorization === `Bearer ${token}` &&
      request.headers()['x-device-grant'] === grant;
    const failure = !authenticated ? { status: 401, code: 'AUTH_INVALID_TOKEN' } : denial;
    if (failure) {
      await route.fulfill({
        status: failure.status,
        headers,
        json: {
          type: 'about:blank',
          title: 'Fixture denial',
          category: 'security',
          status: failure.status,
          code: failure.code,
          correlationId: '00000000-0000-4000-8000-000000000001',
          retriable: false,
        },
      });
      return;
    }
    await route.fulfill({
      headers,
      json: path.endsWith('/tree')
        ? { items: [{ relativePath: 'fixture.txt', kind: 'file' }] }
        : path.endsWith('/repository')
          ? { binding: null, repositories: [] }
          : { changedFiles: [], unifiedDiff: '', sourceDigest: 'fixture-digest' },
    });
  });
  return requests;
}

test('launcher credentials survive Strict Mode and are removed from the URL and refresh', async ({
  page,
}) => {
  const requests = await interceptRunner(page);
  const base = new URL('/?from=launcher', webUrl);
  await page.goto(`${base.href}#${fragment}`);
  await expect(page.getByRole('button', { name: 'fixture.txt' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pair Local Runner' })).toHaveCount(0);
  await expect(page).toHaveURL(base.href);
  expect(requests).toEqual(expect.arrayContaining(['tree', 'diff']));
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);

  const beforeReload = requests.length;
  await page.reload();
  await expect(page.getByRole('button', { name: 'Pair Local Runner' })).toBeVisible();
  await expect(page.getByTestId('engineering-workspace')).toHaveCount(0);
  expect(requests).toHaveLength(beforeReload);
});

test('a partial fragment is scrubbed and an empty URL stays unpaired', async ({ page }) => {
  const requests = await interceptRunner(page);
  await page.goto(new URL('/', webUrl).href);
  await expect(page.getByRole('button', { name: 'Pair Local Runner' })).toBeVisible();
  await changeFragment(page, 'token=fixture-partial');
  await expect(page).toHaveURL(new URL('/', webUrl).href);
  await expect(page.getByTestId('engineering-workspace')).toHaveCount(0);
  expect(requests).toHaveLength(0);
});

for (const denial of [
  { status: 401, code: 'DEVICE_GRANT_EXPIRED' },
  { status: 403, code: 'DEVICE_REVOKED' },
] as const) {
  test(`${denial.code} clears the workspace and shows how to pair again`, async ({ page }) => {
    await interceptRunner(page, denial);
    await page.goto(new URL(`/#${fragment}`, webUrl).href);
    await expect(page.getByText(/Pairing was rejected or expired/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pair Local Runner' })).toBeVisible();
    await expect(page.getByTestId('engineering-workspace')).toHaveCount(0);
    await expect(page).toHaveURL(new URL('/', webUrl).href);
  });
}

test('workspace scope denial does not display protected files', async ({ page }) => {
  await interceptRunner(page, { status: 403, code: 'WORKTREE_ACCESS_DENIED' });
  await page.goto(new URL(`/#${fragment}`, webUrl).href);
  await expect(page.getByTestId('engineering-workspace').getByRole('alert')).toContainText(
    'WORKTREE_ACCESS_DENIED',
  );
  await expect(page.getByRole('button', { name: 'fixture.txt' })).toHaveCount(0);
});

test('a new pairing link can recover the current tab after rejection', async ({ page }) => {
  await interceptRunner(page, { status: 403, code: 'DEVICE_REVOKED' });
  await page.goto(new URL(`/#${fragment}`, webUrl).href);
  await expect(page.getByText(/Pairing was rejected or expired/)).toBeVisible();
  await page.unroute(`${runnerUrl}/**`);
  await interceptRunner(page);
  await changeFragment(page, fragment.toString());
  await expect(page.getByRole('button', { name: 'fixture.txt' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pair Local Runner' })).toHaveCount(0);
  await expect(page).toHaveURL(new URL('/', webUrl).href);
});
