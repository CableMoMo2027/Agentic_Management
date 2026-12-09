import { expect, test } from '@playwright/test';

test.use(process.platform === 'win32' ? { channel: 'msedge' } : {});

test('retries an uncertain create with the same key and reloads the authorized project tasks', async ({
  page,
}) => {
  const workspaceId = '00000000-0000-4000-8000-000000000110';
  const projectId = '00000000-0000-4000-8000-000000000200';
  const otherProjectId = '00000000-0000-4000-8000-000000000201';
  const taskId = 'a931e386-19a8-4581-ad4a-00b39aea4499';
  const createdAt = '2026-12-09T00:00:00Z';
  const requirement = 'Verify starting from an authorized repository';
  const commandKeys: string[] = [];
  let created = false;
  let executionState: 'running' | 'unavailable' | 'succeeded' = 'running';
  let releaseStalledRead: (() => void) | undefined;
  let officeState: 'running' | 'offline' | 'approval' | 'resolved' = 'running';
  const approvalId = 'a931e386-19a8-4581-ad4a-00b39aea4512';
  const approval = {
    id: approvalId,
    projectId,
    taskId,
    revision: 0,
    actionDigest: 'a'.repeat(64),
    approverId: null,
    expiresAt: '2099-12-09T00:00:00Z',
    createdAt,
  };
  let releaseDecision: (() => void) | undefined;
  await page.route(/\/approvals(?:\?|$)/, async (route) => {
    const requestUrl = new URL(route.request().url());
    const current = requestUrl.pathname.includes(projectId);
    const pending = officeState === 'approval';
    await route.fulfill({
      json: {
        hasMore: false,
        items:
          current && (pending || requestUrl.searchParams.get('approvalId') === approvalId)
            ? [{ ...approval, state: pending ? 'pending' : 'approved', actionable: pending }]
            : [],
      },
    });
  });
  await page.route(`**/approvals/${approvalId}/decide`, async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      expectedTaskId: taskId,
      expectedRevision: 0,
      expectedActionDigest: approval.actionDigest,
      decision: 'approved',
    });
    await new Promise<void>((resolve) => {
      releaseDecision = resolve;
    });
    officeState = 'resolved';
    await route.fulfill({ json: { ...approval, state: 'approved', approverId: workspaceId } });
  });
  await page.route(/\/office-activity(?:\?|$)/, async (route) => {
    const requestedProject = new URL(route.request().url()).pathname.split('/')[3];
    if (requestedProject === projectId && officeState === 'offline') {
      await route.abort('connectionreset');
      return;
    }
    const running = officeState === 'running';
    const pending = officeState === 'approval';
    await route.fulfill({
      json: {
        projectId: requestedProject,
        version: (running ? 'a' : pending ? 'b' : 'c').repeat(64),
        hasMore: false,
        desks:
          requestedProject === projectId
            ? [
                {
                  role: 'backend',
                  agentId: 'a931e386-19a8-4581-ad4a-00b39aea4511',
                  taskId,
                  taskState: running ? 'implementing' : 'blocked',
                  revision: 0,
                  runId: 'a931e386-19a8-4581-ad4a-00b39aea4510',
                  runState: running ? 'running' : 'succeeded',
                  pendingApproval: pending,
                  approvalId: pending ? approvalId : null,
                },
                {
                  role: 'backend',
                  agentId: 'b331e386-19a8-4581-ad4a-00b39aea4511',
                  taskId,
                  taskState: 'cancelled',
                  revision: 0,
                  runId: 'b331e386-19a8-4581-ad4a-00b39aea4510',
                  runState: 'cancelled',
                  pendingApproval: false,
                },
                {
                  role: 'specialist',
                  agentId: 'c331e386-19a8-4581-ad4a-00b39aea4511',
                  taskId,
                  taskState: 'blocked',
                  revision: 0,
                  runId: 'c331e386-19a8-4581-ad4a-00b39aea4510',
                  runState: 'failed',
                  pendingApproval: false,
                },
              ]
            : [],
      },
    });
  });
  await page.route('**/repository', (route) =>
    route.fulfill({
      json: {
        binding: { id: projectId, name: 'QA checkout' },
        repositories: [],
      },
      headers: { 'access-control-allow-origin': 'http://127.0.0.1:3000' },
    }),
  );
  await page.route('**/execution', async (route) => {
    if (executionState === 'unavailable') {
      await new Promise<void>((resolve) => {
        releaseStalledRead = resolve;
      });
      await route.abort().catch(() => undefined);
      return;
    }
    const running = executionState === 'running';
    await route.fulfill({
      json: {
        taskState: running ? 'implementing' : 'blocked',
        revision: running ? 1 : 2,
        run: {
          id: 'a931e386-19a8-4581-ad4a-00b39aea4510',
          state: running ? 'running' : 'succeeded',
          changedFiles: [],
          sourceDigest: null,
          sandboxCheck: running ? null : 'passed',
        },
      },
    });
  });
  await page.route('**/api/catalog**', async (route) => {
    const request = route.request();
    const params = new URL(request.url()).searchParams;
    if (request.method() === 'POST') {
      expect(params.get('projectId')).toBe(projectId);
      expect(request.postDataJSON()).toEqual({ requirement, controlMode: 'copilot' });
      const key = request.headers()['idempotency-key'];
      expect(key).toBeTruthy();
      commandKeys.push(key ?? '');
      const wasCreated = created;
      created = true;
      if (!wasCreated) {
        await route.abort('connectionreset');
      } else {
        await route.fulfill({
          status: 201,
          json: { id: taskId, projectId, state: 'draft', revision: 0 },
        });
      }
    } else if (params.has('projectId')) {
      await route.fulfill({
        json: {
          items:
            created && params.get('projectId') === projectId
              ? [{ id: taskId, projectId, state: 'draft', revision: 0 }]
              : [],
        },
      });
    } else if (params.has('workspaceId')) {
      await route.fulfill({
        json: {
          items: [
            {
              id: projectId,
              workspaceId,
              name: 'Authorized Project',
              hasRepository: true,
              revision: 0,
              createdAt,
            },
            {
              id: otherProjectId,
              workspaceId,
              name: 'Other Project',
              hasRepository: true,
              revision: 0,
              createdAt,
            },
          ],
        },
      });
    } else {
      await route.fulfill({
        json: {
          items: [
            { id: workspaceId, ownerId: workspaceId, name: 'QA', kind: 'personal', createdAt },
          ],
        },
      });
    }
  });

  await page.goto('http://127.0.0.1:3000/#token=task-fixture&grant=device-fixture');
  await page.getByLabel('Task requirement').fill(requirement);
  await page.getByRole('button', { name: 'Create task draft' }).click();
  await expect(page.getByRole('form', { name: 'New task draft' }).getByRole('alert')).toContainText(
    'Retry',
  );
  await expect(page.getByLabel('Task requirement')).toBeDisabled();
  const project = page.getByLabel('Project', { exact: true });
  await project.selectOption(otherProjectId);
  await expect(page.getByLabel('Task requirement')).toBeEditable();
  await expect(page.getByLabel('Task requirement')).toHaveValue('');
  await project.selectOption(projectId);
  await expect(page.getByLabel('Task requirement')).toHaveValue(requirement);
  await page.getByRole('button', { name: 'Retry task creation' }).click();
  await expect(page.getByText('Task a931e386 created as a draft.')).toBeVisible();
  await expect(page.getByRole('button', { name: /Task a931e386 draft/ })).toBeVisible();
  await project.selectOption(projectId);
  await expect(page.getByRole('button', { name: /Task a931e386 draft/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Terminal & Approvals' })).toBeDisabled();
  expect(commandKeys).toEqual([commandKeys[0], commandKeys[0]]);

  await page.getByRole('tab', { name: /Split/ }).click();
  const inspector = page.getByRole('region', { name: 'Department and Agent State Inspector' });
  const backendDesk = inspector.getByRole('button', { name: /^Backend Developer.*a931e386/ });
  await expect(backendDesk).toContainText('Task implementing · Run running');
  await expect(
    inspector.getByRole('button', { name: /Backend Developer.*b331e386/ }),
  ).toContainText('Task cancelled · Run cancelled');
  await expect(inspector.getByRole('button', { name: /Specialist.*c331e386/ })).toContainText(
    'Task blocked · Run failed',
  );
  const otherBackendDesk = inspector.getByRole('button', { name: /Backend Developer.*b331e386/ });
  const avatarPreset = page.getByLabel(/Avatar Preset/);
  await otherBackendDesk.click();
  const defaultPreset = await avatarPreset.inputValue();
  await backendDesk.click();
  const avatarOptions = await avatarPreset.locator('option').all();
  const presetValues = await Promise.all(
    avatarOptions.map((option) => option.getAttribute('value')),
  );
  const customPreset = presetValues.find(
    (value): value is string => !!value && value !== defaultPreset,
  );
  if (!customPreset) throw new Error('Expected an alternate Avatar Preset');
  await avatarPreset.selectOption(customPreset);
  await otherBackendDesk.click();
  await expect(avatarPreset).toHaveValue(defaultPreset);
  await backendDesk.click();
  await expect(avatarPreset).toHaveValue(customPreset);
  await expect(inspector.getByRole('button', { name: /Frontend Developer/ })).toContainText(
    'No assigned run',
  );
  officeState = 'offline';
  await expect(page.getByText('Desk activity unavailable')).toBeVisible();
  await expect(backendDesk).toHaveCount(0);
  officeState = 'approval';
  await expect(backendDesk).toContainText('Task blocked · Run succeeded');
  const needsApproval = inspector.getByRole('button', {
    name: /Needs approval for Backend Developer.*a931e386/,
  });
  await needsApproval.press('Enter');
  const inbox = page.getByRole('region', { name: 'Approval inbox' });
  await expect(inbox.getByRole('heading', { name: 'Approval request' })).toBeFocused();
  await expect(inbox.getByText('Task a931e386 · Revision 0')).toBeVisible();
  await inbox.getByRole('button', { name: 'Back to approval inbox' }).click();
  await inbox
    .getByRole('button', { name: /Task a931e386.*Revision 0.*Request a931e386/ })
    .press('Enter');
  await inbox.getByRole('button', { name: 'Approve', exact: true }).press('Enter');
  try {
    await expect(inbox.getByRole('status')).toHaveText('Saving decision…');
    await expect(inbox.getByRole('button', { name: 'Reject', exact: true })).toBeDisabled();
    await expect(needsApproval).toBeVisible();
    await expect.poll(() => Boolean(releaseDecision)).toBe(true);
  } finally {
    releaseDecision?.();
  }
  await expect(inbox.getByRole('status')).toHaveText('Approval approved');
  await expect(needsApproval).toHaveCount(0);
  await inbox.getByRole('button', { name: 'Close approval inbox' }).click();
  await expect(page.getByRole('button', { name: 'Approval inbox', exact: true })).toBeFocused();
  await page.getByRole('tab', { name: /Office \(/ }).click();
  await backendDesk.focus();
  await backendDesk.press('Enter');
  await page.getByRole('button', { name: 'Open linked task' }).press('Enter');
  await expect(page.getByRole('tab', { name: /Split/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: /Task a931e386 draft/ }).click();
  const activity = page.getByRole('region', { name: 'Local Runner activity' });
  await expect(activity).toContainText('Task implementing · Run running');
  executionState = 'unavailable';
  try {
    await expect(activity).toContainText('Status unavailable', { timeout: 9000 });
  } finally {
    executionState = 'succeeded';
    releaseStalledRead?.();
  }
  await expect(activity).toContainText('Task blocked · Run succeeded');
  await expect(activity.getByRole('link', { name: 'View run controls' })).toHaveAttribute(
    'href',
    '#task-execution',
  );
  await project.selectOption(otherProjectId);
  await expect(activity).toHaveCount(0);
  await expect(backendDesk).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open linked task' })).toHaveCount(0);
});
