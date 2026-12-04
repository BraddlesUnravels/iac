import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { verifyRelease } from '../scripts/verify-release.mjs';
import { resolveCustomDomains, validateResolvedCustomDomains } from '../scripts/validate-custom-domains.mjs';

const readFixture = async (name) =>
  JSON.parse(
    await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'),
  );

const catalog = await readFixture('environment.with-qwik.json');
const sourceSha = '0123456789abcdef0123456789abcdef01234567';
const digest =
  'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const certificatePrefix =
  `/subscriptions/${catalog.azure.subscriptionId}/resourceGroups/rg-platform-production` +
  '/providers/Microsoft.App/managedEnvironments/acae-qwik-website-production/managedCertificates/';

const validPayload = {
  schemaVersion: 2,
  application: 'qwik-website',
  environment: 'production',
  sourceRepository: 'BraddlesUnravels/qwik-website',
  sourceRepositoryId: '1367173842',
  release: {
    releaseId: '42',
    releaseTag: 'v1.0.0',
    sourceCommitSha: sourceSha,
    imageTag: `acriacvalidation001.azurecr.io/qwik-website:${sourceSha}`,
    imageDigest: digest,
    sourceRunId: '99',
  },
  customDomains: ['www.braddlesunravels.online', 'braddlesunravels.online'],
};

const createGithubClient = (overrides = {}) => {
  const repository = {
    id: 1367173842,
    full_name: 'BraddlesUnravels/qwik-website',
    owner: { id: 103235805 },
    ...overrides.repository,
  };
  const release = {
    id: 42,
    draft: false,
    prerelease: false,
    published_at: '2026-09-23T00:00:00Z',
    tag_name: 'v1.0.0',
    html_url: 'https://github.com/BraddlesUnravels/qwik-website/releases/tag/v1.0.0',
    ...overrides.release,
  };
  const ref = {
    object: { type: 'commit', sha: sourceSha },
    ...overrides.ref,
  };

  return async (url) => {
    if (url.endsWith('/repos/BraddlesUnravels/qwik-website')) {
      return repository;
    }
    if (url.includes('/releases/')) {
      return release;
    }
    if (url.includes('/git/ref/tags/')) {
      return ref;
    }
    throw new Error(`Unexpected URL ${url}`);
  };
};

test('should accept a verified stable release payload', async () => {
  const result = await verifyRelease({
    payload: validPayload,
    catalog,
    githubClient: createGithubClient(),
  });

  assert.equal(result.valid, true, result.errors.join('\n'));
  assert.equal(result.evidence.sourceCommitSha, sourceSha);
  assert.equal(result.evidence.releaseId, '42');
  assert.deepEqual(result.evidence.customDomains, validPayload.customDomains);
  assert.equal(Object.hasOwn(result.evidence, 'customDomainCertificateIds'), false);
});

test('should reject empty domain input', async () => {
  const result = await verifyRelease({
    payload: {
      ...validPayload,
      customDomains: [],
    },
    catalog,
    githubClient: createGithubClient(),
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /No domains provided/);
});

test('should reject forged repository id even when slug matches', async () => {
  const result = await verifyRelease({
    payload: { ...validPayload, sourceRepositoryId: '1' },
    catalog,
    githubClient: createGithubClient(),
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /sourceRepositoryId must equal/);
});

test('should reject draft releases from GitHub evidence', async () => {
  const result = await verifyRelease({
    payload: validPayload,
    catalog,
    githubClient: createGithubClient({ release: { draft: true } }),
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /draft/i);
});

test('should reject tag commit mismatch', async () => {
  const result = await verifyRelease({
    payload: validPayload,
    catalog,
    githubClient: createGithubClient({
      ref: {
        object: {
          type: 'commit',
          sha: 'fedcba9876543210fedcba9876543210fedcba98',
        },
      },
    }),
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /tag commit does not match/);
});

test('should reject extra payload properties', async () => {
  const result = await verifyRelease({
    payload: { ...validPayload, subscriptionId: 'evil' },
    catalog,
    githubClient: createGithubClient(),
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /Unexpected payload field/);
});

test('should accept payload without optional sourceRunId', async () => {
  const { sourceRunId: _ignored, ...releaseWithoutRunId } =
    validPayload.release;
  const result = await verifyRelease({
    payload: { ...validPayload, release: releaseWithoutRunId },
    catalog,
    githubClient: createGithubClient(),
  });

  assert.equal(result.valid, true, result.errors.join('\n'));
  assert.equal(result.evidence.sourceRunId, undefined);
});

test('should treat GitHub API failures as deployment blockers', async () => {
  const result = await verifyRelease({
    payload: validPayload,
    catalog,
    githubClient: async () => {
      throw new Error('rate limited');
    },
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /Independent GitHub verification failed/);
});


test('should accept a verified main-channel payload', async () => {
  const payload = {
    ...validPayload,
    release: {
      ...validPayload.release,
      releaseId: '99',
      releaseTag: 'main',
    },
  };

  const result = await verifyRelease({
    payload,
    catalog,
    githubClient: async (url) => {
      if (url.endsWith('/repos/BraddlesUnravels/qwik-website')) {
        return {
          id: 1367173842,
          full_name: 'BraddlesUnravels/qwik-website',
          owner: { id: 103235805 },
        };
      }
      if (url.includes('/git/ref/heads/main')) {
        return { object: { type: 'commit', sha: sourceSha } };
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });

  assert.equal(result.valid, true, result.errors.join('\n'));
  assert.equal(result.evidence.releaseTag, 'main');
  assert.equal(result.evidence.releasePublishedAt, null);
});

test('should reject main-channel payload when HEAD does not match source commit', async () => {
  const payload = {
    ...validPayload,
    release: {
      ...validPayload.release,
      releaseId: '99',
      releaseTag: 'main',
    },
  };

  const result = await verifyRelease({
    payload,
    catalog,
    githubClient: async (url) => {
      if (url.endsWith('/repos/BraddlesUnravels/qwik-website')) {
        return {
          id: 1367173842,
          full_name: 'BraddlesUnravels/qwik-website',
          owner: { id: 103235805 },
        };
      }
      if (url.includes('/git/ref/heads/main')) {
        return {
          object: {
            type: 'commit',
            sha: 'fedcba9876543210fedcba9876543210fedcba98',
          },
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /main HEAD commit does not match/);
});

test('should reject invalid and duplicate custom hostnames', async () => {
  const invalid = await verifyRelease({
    payload: {
      ...validPayload,
      customDomains: ['https://example.com', 'example.com'],
    },
    catalog,
    githubClient: createGithubClient(),
  });
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors.join('\n'), /array of valid hostnames/);

  const duplicate = await verifyRelease({
    payload: {
      ...validPayload,
      customDomains: ['www.example.com', 'WWW.EXAMPLE.COM'],
    },
    catalog,
    githubClient: createGithubClient(),
  });
  assert.equal(duplicate.valid, false);
  assert.match(duplicate.errors.join('\n'), /duplicate hostnames/);
});

for (const [label, customDomains] of [
  ['old domain object', { primary: 'www.example.com', additional: [] }],
  ['string instead of array', 'www.example.com'],
  ['non-string hostname', [42]],
]) {
  test(`should reject ${label} before GitHub verification`, async () => {
    let githubCalls = 0;
    const result = await verifyRelease({
      payload: { ...validPayload, customDomains },
      catalog,
      githubClient: async () => { githubCalls += 1; },
    });
    assert.equal(result.valid, false);
    assert.ok(result.errors.length > 0);
    assert.equal(githubCalls, 0);
  });
}

test('should reject repository-supplied certificate IDs', async () => {
  const result = await verifyRelease({
    payload: { ...validPayload, customDomainCertificateIds: [`${certificatePrefix}cert`] },
    catalog,
    githubClient: createGithubClient(),
  });
  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /Unexpected payload field: customDomainCertificateIds/);
});

const readyCertificates = validPayload.customDomains.map((name, index) => ({
  id: `${certificatePrefix}cert-${index}`,
  properties: {
    subjectName: `CN=${name}`,
    provisioningState: 'Succeeded',
  },
}));

const resolve = (certificates, customDomains = validPayload.customDomains) =>
  resolveCustomDomains({ evidence: { ...validPayload, customDomains }, catalog, certificates });

test('should discover certificates by domain regardless of Azure response order', () => {
  const resolution = resolve([...readyCertificates].reverse());
  assert.equal(resolution.valid, true, resolution.errors.join('\n'));
  assert.deepEqual(resolution.bindings, validPayload.customDomains.map((name, index) => ({
    name, certificateId: readyCertificates[index].id,
  })));
  assert.deepEqual(resolution.skipped, []);
});

test('should promote the first matching domain and report skipped domains in input order', () => {
  const domains = ['missing.example.com', ...validPayload.customDomains, 'also-missing.example.com'];
  const resolution = resolve(readyCertificates, domains);
  assert.equal(resolution.valid, true);
  assert.equal(resolution.bindings[0].name, validPayload.customDomains[0]);
  assert.deepEqual(resolution.skipped.map(({ name }) => name), [domains[0], domains.at(-1)]);
  assert.ok(resolution.skipped.every(({ reason }) => /No matching certificate/.test(reason)));
});

test('should skip pending and expired certificates when another domain matches', () => {
  const pending = structuredClone(readyCertificates);
  pending[0].properties.provisioningState = 'Pending';
  const resolution = resolve(pending);
  assert.equal(resolution.valid, true);
  assert.equal(resolution.bindings[0].name, validPayload.customDomains[1]);
  assert.match(resolution.skipped[0].reason, /not ready/);
  const expired = structuredClone(readyCertificates);
  expired[0].properties.expirationDate = '2000-01-01T00:00:00Z';
  assert.equal(resolve(expired).bindings[0].name, validPayload.customDomains[1]);
  assert.match(resolve(expired).skipped[0].reason, /expired/);
  const invalid = structuredClone(readyCertificates);
  invalid[0].properties.valid = false;
  assert.equal(resolve(invalid).bindings[0].name, validPayload.customDomains[1]);
});

test('should fail when none of the requested domains has a usable certificate', () => {
  const pending = structuredClone(readyCertificates);
  pending.forEach(({ properties }) => { properties.provisioningState = 'Pending'; });
  for (const certificates of [[], pending]) {
    const result = resolve(certificates);
    assert.equal(result.valid, false);
    assert.equal(result.skipped.length, validPayload.customDomains.length);
    assert.match(result.errors.join('\n'), /No domains match Azure certificate IDs/);
  }
});

test('should fail for malformed Azure certificate responses rather than silently skip them', () => {
  for (const response of [{ value: readyCertificates }, [null], [{ id: 'broken' }]]) {
    const result = resolve(response);
    assert.equal(result.valid, false);
    assert.match(result.errors.join('\n'), /Azure certificate list/);
  }
});

test('should reject malformed metadata fields even when another domain has a valid certificate', () => {
  for (const [field, value] of [
    ['subjectName', 42],
    ['subjectAlternativeNames', 'www.example.com'],
    ['subjectAlternativeNames', [null]],
    ['valid', 'false'],
    ['provisioningState', { value: 'Succeeded' }],
    ['expirationDate', 4102444800000],
  ]) {
    const certificates = structuredClone(readyCertificates);
    certificates[0].properties[field] = value;
    const result = resolve(certificates);
    assert.equal(result.valid, false, field);
    assert.match(result.errors.join('\n'), /malformed certificate metadata/, field);
    assert.deepEqual(result.bindings, []);
    assert.deepEqual(result.skipped, []);
  }
});

test('should skip pending certificate metadata with unavailable nullable fields', () => {
  const certificates = structuredClone(readyCertificates);
  Object.assign(certificates[0].properties, {
    provisioningState: 'Pending',
    subjectName: null,
    subjectAlternativeNames: null,
    valid: null,
    expirationDate: null,
  });
  const result = resolve(certificates);
  assert.equal(result.valid, true, result.errors.join('\n'));
  assert.equal(result.bindings[0].name, validPayload.customDomains[1]);
  assert.equal(result.skipped[0].name, validPayload.customDomains[0]);
});

test('should ignore matching certificates outside the approved workload scope', () => {
  for (const [original, replacement] of [
    [catalog.azure.subscriptionId, '00000000-0000-0000-0000-000000000000'],
    ['rg-platform-production', 'rg-other'],
    ['acae-qwik-website-production', 'acae-other'],
  ]) {
    const outsideScope = readyCertificates.map((certificate) => ({
      ...certificate, id: certificate.id.replace(original, replacement),
    }));
    assert.equal(resolve(outsideScope).valid, false);
  }
});

test('should choose certificates deterministically when several cover a domain', () => {
  const alternative = { ...readyCertificates[0], id: `${certificatePrefix}zzz` };
  assert.deepEqual(
    resolve([alternative, ...readyCertificates]).bindings,
    resolve([...readyCertificates, alternative]).bindings,
  );
});

test('should validate the resolved domain partition and certificate scope before rendering', () => {
  const result = resolve(readyCertificates);
  const evidence = { ...validPayload, domainResolution: { bindings: result.bindings, skipped: result.skipped } };
  assert.equal(validateResolvedCustomDomains({ evidence, catalog }).valid, true);
  for (const domainResolution of [
    { bindings: result.bindings.slice(1), skipped: [] },
    { bindings: [...result.bindings].reverse(), skipped: [] },
    { bindings: [{ name: validPayload.customDomains[0], certificateId: 'not-an-arm-id' }], skipped: [] },
  ]) {
    assert.equal(validateResolvedCustomDomains({ evidence: { ...evidence, domainResolution }, catalog }).valid, false);
  }
});

for (const [kind, properties] of [
  ['managedCertificates', { subjectName: 'CN=www.example.com' }],
  ['certificates', {
    subjectName: 'other.example.com',
    subjectAlternativeNames: ['CN=WWW.EXAMPLE.COM'],
  }],
]) {
  test(`should accept Azure ${kind} hostname metadata`, () => {
    const id = certificatePrefix.replace('/managedCertificates/', `/${kind}/`) + 'azure-certificate';
    const certificates = [{
      id,
      properties: { ...properties, provisioningState: 'Succeeded' },
    }];
    assert.equal(resolve(certificates, ['www.example.com']).valid, true);
    assert.equal(resolve(certificates, ['unrelated.example.com']).valid, false);
  });
}

for (const prefix of ['', 'CN=']) {
  test(`should support ${prefix || 'bare'} wildcard and SAN names without matching multiple subdomain levels`, () => {
    const certificates = [{
      id: `${certificatePrefix}shared`,
      properties: {
        provisioningState: 'Succeeded',
        subjectName: `${prefix}*.example.com`,
        subjectAlternativeNames: [`${prefix}example.com`],
      },
    }];
    const result = resolve(certificates, ['www.example.com', 'example.com']);
    assert.equal(result.valid, true);
    assert.deepEqual(result.bindings.map(({ certificateId }) => certificateId), [certificates[0].id, certificates[0].id]);
    assert.equal(resolve(certificates, ['nested.www.example.com']).valid, false);
  });
}

for (const planResult of ['success', 'failure']) {
  test(`should report skipped domains in the final workflow summary after plan ${planResult}`, async (t) => {
    const workflow = await readFile(
      new URL('../.github/workflows/deploy-single-container-release.yml', import.meta.url), 'utf8',
    );
    const summaryScript = workflow.split('      - name: Publish result\n')[1]?.split('        run: |\n')[1];
    assert.ok(summaryScript, 'Release workflow must publish a final summary');
    const directory = await mkdtemp(join(tmpdir(), 'domain-summary-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const summaryPath = join(directory, 'summary.md');
    const result = spawnSync('bash', ['-c', summaryScript.replace(/^ {10}/gm, '')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_STEP_SUMMARY: summaryPath,
        GITHUB_SHA: sourceSha,
        APPLICATION: 'qwik-website',
        VERIFY_RESULT: 'success',
        PLAN_RESULT: planResult,
        DEPLOY_RESULT: planResult === 'success' ? 'success' : 'skipped',
        SOURCE_SHA: sourceSha,
        RELEASE_TAG: 'v1.0.0',
        RELEASE_ID: '42',
        IMAGE_DIGEST: digest,
        DEPLOYMENT_NAME: '',
        LIVE_URL: planResult === 'success' ? 'https://www.example.com' : '',
        SKIPPED_DOMAINS: JSON.stringify([{ name: 'missing.example.com', reason: 'No matching certificate found' }]),
      },
    });
    assert.equal(result.status, planResult === 'success' ? 0 : 1, result.stderr);
    const summary = await readFile(summaryPath, 'utf8');
    assert.match(summary, /Skipped invalid domains/);
    assert.match(summary, /`missing.example.com`: No matching certificate found/);
  });
}
