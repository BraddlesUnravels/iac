import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const catalogPath = join(root, 'tests/fixtures/environment.with-qwik.json');
const contractPath = join(root, 'tests/fixtures/workload.qwik-valid.json');
const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
const workload = catalog.workloads['qwik-website'];
const sourceSha = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;
const domains = ['www.braddlesunravels.online', 'braddlesunravels.online'];
const certificateIds = ['www-certificate', 'apex-certificate'].map((name) =>
  `/subscriptions/${catalog.azure.subscriptionId}/resourceGroups/${workload.resourceGroup}` +
  `/providers/Microsoft.App/managedEnvironments/${workload.containerAppsEnvironmentName}/managedCertificates/${name}`,
);

const setup = async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'acr-resolver-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'az'), `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  'account show --query id --output tsv') printf '%s\\n' "$MOCK_SUBSCRIPTION" ;;
  'account show --query tenantId --output tsv') printf '%s\\n' "$MOCK_TENANT" ;;
  'bicep version') echo 'Bicep CLI version 0.47.16' ;;
  'group show '*) ;;
  'containerapp env certificate list '*)
    printf '%s\\n' "$*" >> "$MOCK_AZ_LOG"
    if [[ "\${MOCK_CERTIFICATE_FAILURE:-false}" == 'true' ]]; then
      echo 'Azure certificate API unavailable' >&2
      exit 1
    fi
    printf '%s\\n' "$MOCK_CERTIFICATES"
    ;;
  'rest --method get '*)
    printf '%s\\n' "$*" >> "$MOCK_AZ_LOG"
    printf '%s\\n' "$MOCK_PERMISSIONS"
    ;;
  'acr show '*) printf '%s\\n' "$MOCK_ACR" ;;
  'acr login '*) echo '{"accessToken":"test-refresh-token"}' ;;
  'deployment group what-if '*)
    printf '%s\\n' "$*" >> "$MOCK_AZ_LOG"
    cat "$MOCK_WHAT_IF"
    ;;
  'deployment group create '*) printf '%s\\n' "$*" >> "$MOCK_AZ_LOG" ;;
  *) echo "Unexpected az command: $*" >&2; exit 1 ;;
esac
`, { mode: 0o700 });
  await writeFile(join(directory, 'curl'), `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *'/oauth2/token'* ]]; then
  echo '{"access_token":"test-access-token"}'
else
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dump-header) printf 'Docker-Content-Digest: %s\\r\\n' "$MOCK_DIGEST" > "$2"; shift 2 ;;
      --output) echo '{}' > "$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  printf '200'
fi
`, { mode: 0o700 });
  const evidencePath = join(directory, 'evidence.json');
  await writeFile(evidencePath, JSON.stringify({
    application: 'qwik-website',
    sourceRepository: workload.repository,
    sourceRepositoryId: workload.repositoryId,
    sourceRepositoryOwnerId: workload.repositoryOwnerId,
    sourceCommitSha: sourceSha,
    releaseId: 1,
    imageTag: `${catalog.azure.containerRegistryLoginServer}/qwik-website:${sourceSha}`,
    imageDigest: digest,
    customDomains: domains,
  }));
  return {
    evidencePath,
    env: {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      MOCK_SUBSCRIPTION: catalog.azure.subscriptionId,
      MOCK_TENANT: catalog.azure.tenantId,
      MOCK_CERTIFICATES: JSON.stringify(certificateIds.map((id, index) => ({
        id,
        properties: { subjectName: `CN=${domains[index]}`, provisioningState: 'Succeeded' },
      }))),
      MOCK_PERMISSIONS: JSON.stringify({ value: [{ actions: ['*'], notActions: [] }] }),
      MOCK_DIGEST: digest,
      MOCK_AZ_LOG: join(directory, 'az.log'),
      MOCK_WHAT_IF: join(root, 'tests/fixtures/what-if.qwik-nochange.json'),
      MOCK_ACR: JSON.stringify({
        name: catalog.azure.containerRegistryName,
        loginServer: catalog.azure.containerRegistryLoginServer,
        sku: 'Basic',
        roleMode: 'AbacRepositoryPermissions',
        admin: false,
      }),
    },
  };
};

test('should emit only JSON on stdout and validation status on stderr from the ACR resolver', async (t) => {
  const { env } = await setup(t);
  const result = spawnSync('bash', [
    join(root, 'scripts/resolve-acr-image.sh'), catalogPath, 'qwik-website', sourceSha,
  ], { env, encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  const resolved = JSON.parse(result.stdout);
  assert.equal(resolved.imageDigest, digest);
  assert.equal(resolved.sourceCommitSha, sourceSha);
  assert.equal(resolved.imageTag, `${catalog.azure.containerRegistryLoginServer}/qwik-website:${sourceSha}`);
  assert.match(result.stderr, /Validated environment catalog:/);
});

for (const mismatch of [false, true]) {
  test(`should ${mismatch ? 'reject a mismatched' : 'accept a matching'} live digest during planner preflight`, async (t) => {
    const { env, evidencePath } = await setup(t);
    if (mismatch) env.MOCK_DIGEST = `sha256:${'c'.repeat(64)}`;
    const result = spawnSync('bash', [
      join(root, 'scripts/deploy-workload-release.sh'),
      'preflight', 'qwik-website', catalogPath, contractPath, evidencePath,
    ], { env, encoding: 'utf8' });

    if (mismatch) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Resolved ACR digest does not match verified release evidence/);
      assert.doesNotMatch(result.stdout, /preflight=ok/);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /preflight=ok/);
      assert.ok(result.stdout.includes(`imageDigest=${digest}`));
      assert.doesNotMatch(result.stderr, /using independently verified release digest/);
    }

  });
}

for (const operation of ['preflight', 'what-if', 'apply']) {
  test(`should stop before certificate lookup when certificate reads are missing during ${operation}`, async (t) => {
    const { env, evidencePath } = await setup(t);
    env.MOCK_PERMISSIONS = JSON.stringify({
      value: [{ actions: ['*'], notActions: ['Microsoft.App/managedEnvironments/managedCertificates/read'] }],
    });
    const result = spawnSync('bash', [
      join(root, 'scripts/deploy-workload-release.sh'),
      operation, 'qwik-website', catalogPath, contractPath, evidencePath,
    ], { env, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Microsoft.App\/managedEnvironments\/managedCertificates\/read/);
    const commands = await readFile(env.MOCK_AZ_LOG, 'utf8');
    assert.doesNotMatch(commands, /containerapp env certificate list|deployment group (what-if|create)/);
  });

  test(`should skip an unmatched primary and continue ${operation} with the next matching domain`, async (t) => {
    const { env, evidencePath } = await setup(t);
    const certificates = JSON.parse(env.MOCK_CERTIFICATES);
    certificates[0].properties.provisioningState = 'Pending';
    env.MOCK_CERTIFICATES = JSON.stringify(certificates);
    const result = spawnSync('bash', [
      join(root, 'scripts/deploy-workload-release.sh'),
      operation, 'qwik-website', catalogPath, contractPath, evidencePath,
    ], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Skipped invalid domain.*not ready/);
    const resolved = JSON.parse(await readFile(evidencePath, 'utf8'));
    assert.deepEqual(resolved.domainResolution.bindings, [{
      name: domains[1], certificateId: certificateIds[1],
    }]);
    assert.equal(resolved.domainResolution.skipped[0].name, domains[0]);
    assert.match(result.stdout, /skippedDomain=www.braddlesunravels.online/);
  });
}

test('should fail before deployment and publish skipped-domain diagnostics when no certificates match', async (t) => {
  const { env, evidencePath } = await setup(t);
  env.MOCK_CERTIFICATES = '[]';
  env.GITHUB_OUTPUT = join(evidencePath, '..', 'github-output');
  const result = spawnSync('bash', [
    join(root, 'scripts/deploy-workload-release.sh'),
    'apply', 'qwik-website', catalogPath, contractPath, evidencePath,
  ], { env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No domains match Azure certificate IDs/);
  assert.doesNotMatch(await readFile(env.MOCK_AZ_LOG, 'utf8'), /deployment group (what-if|create)/);
  const output = await readFile(env.GITHUB_OUTPUT, 'utf8');
  assert.match(output, /skipped-domains=.*www.braddlesunravels.online/);
});

test('should fail empty domain input before any Azure operation', async (t) => {
  const { env, evidencePath } = await setup(t);
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  evidence.customDomains = [];
  await writeFile(evidencePath, JSON.stringify(evidence));
  const result = spawnSync('bash', [
    join(root, 'scripts/deploy-workload-release.sh'),
    'apply', 'qwik-website', catalogPath, contractPath, evidencePath,
  ], { env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No domains provided/);
  await assert.rejects(readFile(env.MOCK_AZ_LOG), { code: 'ENOENT' });
});

test('should fail certificate API errors rather than treat them as unmatched domains', async (t) => {
  const { env, evidencePath } = await setup(t);
  env.MOCK_CERTIFICATE_FAILURE = 'true';
  const result = spawnSync('bash', [
    join(root, 'scripts/deploy-workload-release.sh'),
    'apply', 'qwik-website', catalogPath, contractPath, evidencePath,
  ], { env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Azure certificate API unavailable/);
  assert.doesNotMatch(result.stderr, /Skipped invalid domain/);
  assert.doesNotMatch(await readFile(env.MOCK_AZ_LOG, 'utf8'), /deployment group (what-if|create)/);
});

test('should block apply on malformed certificate fields despite another usable match', async (t) => {
  const { env, evidencePath } = await setup(t);
  const certificates = JSON.parse(env.MOCK_CERTIFICATES);
  certificates[0].properties.valid = 'false';
  env.MOCK_CERTIFICATES = JSON.stringify(certificates);
  const result = spawnSync('bash', [
    join(root, 'scripts/deploy-workload-release.sh'),
    'apply', 'qwik-website', catalogPath, contractPath, evidencePath,
  ], { env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /malformed certificate metadata/);
  assert.doesNotMatch(result.stderr, /Skipped invalid domain/);
  assert.doesNotMatch(await readFile(env.MOCK_AZ_LOG, 'utf8'), /deployment group (what-if|create)/);
});

test('should reject changed domain bindings between planning and apply', async (t) => {
  const { env, evidencePath } = await setup(t);
  const args = [
    join(root, 'scripts/deploy-workload-release.sh'),
    'preflight', 'qwik-website', catalogPath, contractPath, evidencePath,
  ];
  const plan = spawnSync('bash', args, { env, encoding: 'utf8' });
  assert.equal(plan.status, 0, plan.stderr);
  const certificates = JSON.parse(env.MOCK_CERTIFICATES);
  certificates[0].id += '-replacement';
  env.MOCK_CERTIFICATES = JSON.stringify(certificates);
  args[1] = 'apply';
  const result = spawnSync('bash', args, { env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /bindings changed since planning/);
  assert.doesNotMatch(await readFile(env.MOCK_AZ_LOG, 'utf8'), /deployment group (what-if|create)/);
});

for (const operation of ['what-if', 'apply']) {
  test(`should use the appropriate RBAC validation level for ${operation}`, async (t) => {
    const { env, evidencePath } = await setup(t);
    const result = spawnSync('bash', [
      join(root, 'scripts/deploy-workload-release.sh'),
      operation, 'qwik-website', catalogPath, contractPath, evidencePath,
    ], { env, encoding: 'utf8' });

    assert.equal(result.status, 0, result.stderr);
    const commands = await readFile(env.MOCK_AZ_LOG, 'utf8');
    assert.match(commands, /deployment group what-if /);
    if (operation === 'what-if') {
      assert.match(commands, /--validation-level ProviderNoRbac/);
      assert.doesNotMatch(commands, /deployment group create/);
      assert.match(result.stdout, /No material workload changes/);
    } else {
      assert.doesNotMatch(commands, /--validation-level/);
      assert.match(commands, /deployment group create /);
      assert.match(result.stdout, /deploymentName=qwik-/);
    }
  });
}

test('should still reject unrelated resource changes during read-only planner what-if', async (t) => {
  const { env, evidencePath } = await setup(t);
  env.MOCK_WHAT_IF = join(root, 'tests/fixtures/what-if.qwik-unrelated.json');
  const result = spawnSync('bash', [
    join(root, 'scripts/deploy-workload-release.sh'),
    'what-if', 'qwik-website', catalogPath, contractPath, evidencePath,
  ], { env, encoding: 'utf8' });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /shared platform resource|unapproved resource/);
  const commands = await readFile(env.MOCK_AZ_LOG, 'utf8');
  assert.match(commands, /--validation-level ProviderNoRbac/);
  assert.doesNotMatch(commands, /deployment group create/);
});

for (const operation of ['preflight', 'what-if', 'apply']) {
  test(`should stop before what-if/apply when live deployment permissions are missing during ${operation}`, async (t) => {
    const { env, evidencePath } = await setup(t);
    env.MOCK_PERMISSIONS = JSON.stringify({ value: [{ actions: ['*/read'], notActions: [] }] });
    const result = spawnSync('bash', [
      join(root, 'scripts/deploy-workload-release.sh'),
      operation, 'qwik-website', catalogPath, contractPath, evidencePath,
    ], { env, encoding: 'utf8' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Deployment permission preflight failed/);
    assert.match(result.stderr, /Microsoft.Resources\/deployments\/whatIf\/action/);
    assert.doesNotMatch(result.stdout, /preflight=ok/);
    const commands = await readFile(env.MOCK_AZ_LOG, 'utf8');
    assert.ok(commands.includes(`/resourceGroups/${workload.resourceGroup}/providers/Microsoft.Authorization/permissions`));
    assert.doesNotMatch(commands, /deployment group (what-if|create)/);
  });
}
