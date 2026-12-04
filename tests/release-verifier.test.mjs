import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { verifyRelease } from '../scripts/verify-release.mjs';

const readFixture = async (name) =>
  JSON.parse(
    await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'),
  );

const catalog = await readFixture('environment.with-qwik.json');
const sourceSha = '0123456789abcdef0123456789abcdef01234567';
const digest =
  'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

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
  customDomains: {
    primary: 'www.braddlesunravels.online',
    additional: ['braddlesunravels.online'],
  },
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
});

test('should accept empty custom domains when no certificates are configured', async () => {
  const noDomainCatalog = structuredClone(catalog);
  const qwikWorkload = noDomainCatalog.workloads['qwik-website'];
  qwikWorkload.customDomainCertificateId = null;
  qwikWorkload.additionalCustomDomainCertificateIds = [];
  const result = await verifyRelease({
    payload: {
      ...validPayload,
      customDomains: { primary: null, additional: [] },
    },
    catalog: noDomainCatalog,
    githubClient: createGithubClient(),
  });

  assert.equal(result.valid, true, result.errors.join('\n'));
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

test('should reject a hostname that does not match the configured certificate slots', async () => {
  const result = await verifyRelease({
    payload: {
      ...validPayload,
      customDomains: { primary: 'www.braddlesunravels.online', additional: [] },
    },
    catalog,
    githubClient: createGithubClient(),
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /must contain 1 hostname/);
});

test('should reject invalid and duplicate custom hostnames', async () => {
  const invalid = await verifyRelease({
    payload: {
      ...validPayload,
      customDomains: { primary: 'https://example.com', additional: ['example.com'] },
    },
    catalog,
    githubClient: createGithubClient(),
  });
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors.join('\n'), /primary must be null or a valid hostname/);

  const duplicate = await verifyRelease({
    payload: {
      ...validPayload,
      customDomains: {
        primary: 'www.example.com',
        additional: ['WWW.EXAMPLE.COM'],
      },
    },
    catalog,
    githubClient: createGithubClient(),
  });
  assert.equal(duplicate.valid, false);
  assert.match(duplicate.errors.join('\n'), /duplicate hostnames/);
});
