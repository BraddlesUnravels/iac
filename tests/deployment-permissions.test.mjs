import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { validateDeploymentPermissions } from '../scripts/validate-deployment-permissions.mjs';

const permission = (actions, notActions = []) => ({ actions, notActions });
const planner = permission([
  'Microsoft.Resources/deployments/read',
  'Microsoft.Resources/deployments/validate/action',
  'Microsoft.Resources/deployments/whatIf/action',
]);

test('should fail with an actionable scoped planner repair when Reader alone is used', () => {
  assert.throws(
    () => validateDeploymentPermissions({ value: [permission(['*/read'])] }, 'preflight'),
    /whatIf\/action[\s\S]*deployment-planner\.bicep[\s\S]*do not grant Contributor/,
  );
});

test('should allow planning without resource write when Reader plus the custom role is present', () => {
  for (const operation of ['preflight', 'what-if']) {
    validateDeploymentPermissions({ value: [permission(['*/read']), planner] }, operation);
  }
  assert.throws(
    () => validateDeploymentPermissions({ value: [planner] }, 'apply'),
    /Microsoft.Resources\/deployments\/write/,
  );
});

test('should permit protected apply with Contributor despite its IAM exclusions', () => {
  validateDeploymentPermissions({
    value: [permission(['*'], ['Microsoft.Authorization/*/write', 'Microsoft.Authorization/*/delete'])],
  }, 'apply');
});

test('should only subtract NotActions permissions from the same role, not other roles', () => {
  const excluded = permission(['*'], ['Microsoft.Resources/deployments/whatIf/action']);
  assert.throws(() => validateDeploymentPermissions({ value: [excluded] }, 'what-if'), /whatIf\/action/);
  validateDeploymentPermissions({ value: [excluded, planner] }, 'what-if');
});

test('should match actions case-insensitively and require the full action', () => {
  validateDeploymentPermissions({ value: [permission(['microsoft.resources/DEPLOYMENTS/*'])] }, 'what-if');
  assert.throws(
    () => validateDeploymentPermissions({ value: [permission(['Microsoft.Resources/deployments/whatIf/actionExtra'])] }, 'what-if'),
    /whatIf\/action/,
  );
});

test('should fail closed for missing, malformed, empty and incomplete permission responses', () => {
  for (const response of [
    null, {}, { value: [] }, { value: [permission(['*'])], nextLink: 'next-page' },
    { value: [{}] }, { value: [permission([null])] },
  ]) {
    assert.throws(() => validateDeploymentPermissions(response, 'what-if'));
  }
  assert.throws(() => validateDeploymentPermissions({ value: [planner] }, 'verify'), /Unsupported/);
});

test('should require both certificate reads only when custom domains are enabled', () => {
  const certificateActions = [
    'Microsoft.App/managedEnvironments/managedCertificates/read',
    'Microsoft.App/managedEnvironments/certificates/read',
  ];
  for (const operation of ['preflight', 'what-if', 'apply']) {
    for (const missing of certificateActions) {
      const response = { value: [permission(['*'], [missing])] };
      validateDeploymentPermissions(response, operation);
      assert.throws(
        () => validateDeploymentPermissions(response, operation, { customDomainsEnabled: true }),
        (error) => error.message.includes(missing) && error.message.includes('foundation operator'),
      );
    }
    validateDeploymentPermissions(
      { value: [permission(['*/read']), planner, permission(['Microsoft.Resources/deployments/write', 'Microsoft.App/containerApps/write'])] },
      operation,
      { customDomainsEnabled: true },
    );
  }
});

test('should allow custom-domain apply with the workload foundation deployer role', async () => {
  const bicep = await readFile(
    new URL('../modules/role-assignment/workload-roles.bicep', import.meta.url), 'utf8',
  );
  const actionsBlock = bicep.match(/actions:\s*\[([\s\S]*?)\]/)?.[1];
  assert.ok(actionsBlock, 'Workload role must define allowed actions');
  const actions = [...actionsBlock.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  validateDeploymentPermissions(
    { value: [permission(actions)] },
    'apply',
    { customDomainsEnabled: true },
  );
});
