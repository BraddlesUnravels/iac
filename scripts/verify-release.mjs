#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { loadAndValidateEnvironment } from './validate-environment.mjs';

const REQUIRED_PAYLOAD_KEYS = [
  'schemaVersion',
  'application',
  'environment',
  'sourceRepository',
  'sourceRepositoryId',
  'release',
  'customDomains',
];

const ALLOWED_PAYLOAD_KEYS = new Set(REQUIRED_PAYLOAD_KEYS);
const REQUIRED_RELEASE_KEYS = [
  'releaseId',
  'releaseTag',
  'sourceCommitSha',
  'imageTag',
  'imageDigest',
];
const ALLOWED_RELEASE_KEYS = new Set([...REQUIRED_RELEASE_KEYS, 'sourceRunId']);
const ALLOWED_CUSTOM_DOMAIN_KEYS = new Set(['primary', 'additional']);

const shaPattern = /^[0-9a-f]{40}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const releaseTagPattern = /^v[0-9]+\.[0-9]+\.[0-9]+$/;
const positiveDecimalPattern = /^[1-9][0-9]*$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const hostnamePattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/i;
const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const defaultFetchJson = async (url, { headers } = {}) => {
  const response = await fetch(url, { headers });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `GitHub API request failed (${response.status}) for ${url}: ${body.slice(0, 200)}`,
    );
  }

  return response.json();
};

const rejectField = (errors, condition, message) => {
  if (condition) {
    errors.push(message);
  }
};

export const verifyRelease = async ({
  payload,
  catalog,
  githubClient = defaultFetchJson,
  githubToken,
  iacRepository,
  iacRepositoryId,
}) => {
  const errors = [];

  if (!isPlainObject(payload)) {
    return { valid: false, errors: ['Release payload must be a JSON object'] };
  }

  const keys = Object.keys(payload);

  for (const key of keys) {
    if (!ALLOWED_PAYLOAD_KEYS.has(key)) {
      errors.push(`Unexpected payload field: ${key}`);
    }
  }

  for (const key of REQUIRED_PAYLOAD_KEYS) {
    if (!(key in payload)) {
      errors.push(`Missing payload field: ${key}`);
    }
  }

  const releasePayload = payload.release;
  const customDomains = payload.customDomains;

  if (!isPlainObject(releasePayload)) {
    errors.push('release must be an object');
  } else {
    for (const key of Object.keys(releasePayload)) {
      if (!ALLOWED_RELEASE_KEYS.has(key)) {
        errors.push(`Unexpected release field: ${key}`);
      }
    }

    for (const key of REQUIRED_RELEASE_KEYS) {
      if (!(key in releasePayload)) {
        errors.push(`Missing release field: ${key}`);
      }
    }
  }

  if (!isPlainObject(customDomains)) {
    errors.push('customDomains must be an object');
  } else {
    for (const key of Object.keys(customDomains)) {
      if (!ALLOWED_CUSTOM_DOMAIN_KEYS.has(key)) {
        errors.push(`Unexpected customDomains field: ${key}`);
      }
    }

    if (!('primary' in customDomains)) {
      errors.push('customDomains.primary is required');
    }
    if (!('additional' in customDomains)) {
      errors.push('customDomains.additional is required');
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  rejectField(errors, payload.schemaVersion !== 2, 'schemaVersion must equal 2');
  rejectField(
    errors,
    typeof payload.application !== 'string' || !payload.application,
    'application must be a non-empty string',
  );
  rejectField(
    errors,
    payload.environment !== 'production',
    'environment must equal production',
  );
  rejectField(
    errors,
    typeof payload.sourceRepository !== 'string' ||
      !repositoryPattern.test(payload.sourceRepository),
    'sourceRepository must be owner/repo',
  );
  rejectField(
    errors,
    !positiveDecimalPattern.test(String(payload.sourceRepositoryId)),
    'sourceRepositoryId must be a positive decimal string',
  );
  rejectField(
    errors,
    !positiveDecimalPattern.test(String(releasePayload.releaseId)),
    'release.releaseId must be a positive decimal string',
  );
  if ('sourceRunId' in releasePayload) {
    rejectField(
      errors,
      !positiveDecimalPattern.test(String(releasePayload.sourceRunId)),
      'release.sourceRunId must be a positive decimal string',
    );
  }
  const isMainChannel = releasePayload.releaseTag === 'main';
  rejectField(
    errors,
    !(releaseTagPattern.test(releasePayload.releaseTag) || isMainChannel),
    'release.releaseTag must match vMAJOR.MINOR.PATCH or equal main',
  );
  rejectField(
    errors,
    !shaPattern.test(releasePayload.sourceCommitSha),
    'release.sourceCommitSha must be 40 lowercase hex characters',
  );
  rejectField(
    errors,
    !digestPattern.test(releasePayload.imageDigest),
    'release.imageDigest must be a lowercase sha256 digest',
  );
  rejectField(
    errors,
    typeof releasePayload.imageTag !== 'string' ||
      releasePayload.imageTag.length === 0,
    'release.imageTag must be a non-empty string',
  );

  for (const [key, value] of Object.entries(releasePayload)) {
    if (typeof value === 'string' && /[<>`$\\]/.test(value)) {
      errors.push(`release.${key} contains unsafe characters`);
    }
  }

  const additionalDomains = customDomains.additional;
  rejectField(
    errors,
    customDomains.primary !== null &&
      (typeof customDomains.primary !== 'string' ||
        !hostnamePattern.test(customDomains.primary)),
    'customDomains.primary must be null or a valid hostname',
  );
  rejectField(
    errors,
    !Array.isArray(additionalDomains) ||
      additionalDomains.some(
        (domain) =>
          typeof domain !== 'string' || !hostnamePattern.test(domain),
      ),
    'customDomains.additional must contain valid hostnames',
  );
  if (
    typeof customDomains.primary === 'string' &&
    Array.isArray(additionalDomains)
  ) {
    const domainNames = new Set([customDomains.primary.toLowerCase()]);
    for (const domain of additionalDomains) {
      if (typeof domain !== 'string' || !hostnamePattern.test(domain)) {
        continue;
      }
      if (domainNames.has(domain.toLowerCase())) {
        errors.push('customDomains contains duplicate hostnames');
      }
      domainNames.add(domain.toLowerCase());
    }
  }

  const workload = Object.hasOwn(catalog.workloads, payload.application)
    ? catalog.workloads[payload.application]
    : undefined;

  if (!workload) {
    errors.push(`Unknown application: ${payload.application}`);
    return { valid: false, errors };
  }

  if (payload.environment !== catalog.name) {
    errors.push('Payload environment does not match catalog');
  }

  if (
    payload.sourceRepository.toLowerCase() !== workload.repository.toLowerCase()
  ) {
    errors.push(`sourceRepository must equal ${workload.repository}`);
  }

  if (String(payload.sourceRepositoryId) !== workload.repositoryId) {
    errors.push(`sourceRepositoryId must equal ${workload.repositoryId}`);
  }

  const expectedImagePrefix = `${catalog.azure.containerRegistryLoginServer}/${workload.containerRepository}:`;
  if (
    releasePayload.imageTag !==
    `${expectedImagePrefix}${releasePayload.sourceCommitSha}`
  ) {
    errors.push(
      `release.imageTag must equal ${expectedImagePrefix}<sourceCommitSha>`,
    );
  }

  const catalogHasPrimaryCertificate =
    workload.customDomainCertificateId !== null;
  if (
    (typeof customDomains.primary === 'string') !==
    catalogHasPrimaryCertificate
  ) {
    errors.push(
      'customDomains.primary must be set exactly when a primary custom-domain certificate is configured',
    );
  }
  if (
    customDomains.primary === null &&
    (Array.isArray(additionalDomains) && additionalDomains.length > 0)
  ) {
    errors.push('customDomains.additional requires customDomains.primary');
  }
  if (
    Array.isArray(additionalDomains) &&
    additionalDomains.length !==
      workload.additionalCustomDomainCertificateIds.length
  ) {
    errors.push(
      `customDomains.additional must contain ${workload.additionalCustomDomainCertificateIds.length} hostname(s) to match the configured additional certificate slots`,
    );
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'braddlesunravels-iac-verify-release',
  };

  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  let repository;
  let githubRelease;
  let tagCommitSha;
  let releasePublishedAt;
  let releaseHtmlUrl;

  try {
    repository = await githubClient(
      `https://api.github.com/repos/${workload.repository}`,
      { headers },
    );

    if (isMainChannel) {
      // Manual main deploys: releaseId is the source workflow run id; commit must be main HEAD.
      const mainRef = await githubClient(
        `https://api.github.com/repos/${workload.repository}/git/ref/heads/main`,
        { headers },
      );
      tagCommitSha = mainRef.object?.sha;
      releasePublishedAt = null;
      releaseHtmlUrl = `https://github.com/${workload.repository}/commit/${releasePayload.sourceCommitSha}`;
    } else {
      githubRelease = await githubClient(
        `https://api.github.com/repos/${workload.repository}/releases/${releasePayload.releaseId}`,
        { headers },
      );

      const ref = await githubClient(
        `https://api.github.com/repos/${workload.repository}/git/ref/tags/${encodeURIComponent(releasePayload.releaseTag)}`,
        { headers },
      );

      if (ref.object?.type === 'commit') {
        tagCommitSha = ref.object.sha;
      } else if (ref.object?.type === 'tag') {
        const tagObject = await githubClient(ref.object.url, { headers });
        tagCommitSha = tagObject.object?.sha;
      } else {
        errors.push('Release tag does not resolve to a commit');
      }

      releasePublishedAt = githubRelease.published_at;
      releaseHtmlUrl = githubRelease.html_url;
    }
  } catch (error) {
    return {
      valid: false,
      errors: [
        ...errors,
        `Independent GitHub verification failed: ${error.message}`,
      ],
    };
  }

  if (String(repository.id) !== workload.repositoryId) {
    errors.push('GitHub repository immutable ID does not match catalog');
  }

  if (String(repository.owner?.id) !== workload.repositoryOwnerId) {
    errors.push('GitHub repository owner ID does not match catalog');
  }

  const fullName = repository.full_name;
  if (
    typeof fullName !== 'string' ||
    fullName.toLowerCase() !== workload.repository.toLowerCase()
  ) {
    errors.push('GitHub repository full_name does not match catalog');
  }

  if (!isMainChannel) {
    if (githubRelease.draft === true) {
      errors.push('Release is a draft');
    }

    if (githubRelease.prerelease === true) {
      errors.push('Release is a prerelease');
    }

    if (!githubRelease.published_at) {
      errors.push('Release is not published');
    }

    if (githubRelease.tag_name !== releasePayload.releaseTag) {
      errors.push('Release tag_name does not match release.releaseTag');
    }
  }

  if (!shaPattern.test(String(tagCommitSha ?? ''))) {
    errors.push(
      isMainChannel
        ? 'main branch commit SHA is missing or malformed'
        : 'Peeled tag commit SHA is missing or malformed',
    );
  } else if (tagCommitSha !== releasePayload.sourceCommitSha) {
    errors.push(
      isMainChannel
        ? 'main HEAD commit does not match release.sourceCommitSha'
        : 'Release tag commit does not match release.sourceCommitSha',
    );
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const evidence = {
    application: payload.application,
    environment: payload.environment,
    sourceRepository: workload.repository,
    sourceRepositoryId: workload.repositoryId,
    sourceRepositoryOwnerId: workload.repositoryOwnerId,
    releaseId: String(releasePayload.releaseId),
    releaseTag: releasePayload.releaseTag,
    releasePublishedAt,
    releaseHtmlUrl,
    sourceCommitSha: releasePayload.sourceCommitSha,
    imageTag: releasePayload.imageTag,
    imageDigest: releasePayload.imageDigest,
    sourceRunId:
      'sourceRunId' in releasePayload
        ? String(releasePayload.sourceRunId)
        : undefined,
    customDomains: {
      primary: customDomains.primary,
      additional: additionalDomains,
    },
    releaseIdentityKey: `${payload.application}:${releasePayload.releaseId}:${releasePayload.sourceCommitSha}:${releasePayload.imageDigest}:${JSON.stringify(customDomains)}`,
    iacRepository: iacRepository ?? null,
    iacRepositoryId: iacRepositoryId ?? null,
  };

  return { valid: true, errors: [], evidence };
};

export const loadAndVerifyRelease = async ({
  payloadPath,
  catalogPath,
  githubClient,
  githubToken,
  iacRepository,
  iacRepositoryId,
}) => {
  const environmentResult = await loadAndValidateEnvironment(catalogPath);

  if (!environmentResult.valid) {
    return {
      valid: false,
      errors: ['Environment validation failed', ...environmentResult.errors],
    };
  }

  let payload;

  try {
    payload = JSON.parse(await readFile(payloadPath, 'utf8'));
  } catch (error) {
    return {
      valid: false,
      errors: [`Unable to parse release payload JSON: ${error.message}`],
    };
  }

  return verifyRelease({
    payload,
    catalog: environmentResult.catalog,
    githubClient,
    githubToken,
    iacRepository,
    iacRepositoryId,
  });
};

const main = async () => {
  const [payloadPath, catalogPath] = process.argv.slice(2);

  if (!payloadPath || !catalogPath) {
    throw new Error(
      'Usage: verify-release.mjs <client-payload.json> <environment.json>',
    );
  }

  const result = await loadAndVerifyRelease({
    payloadPath,
    catalogPath,
    githubToken: process.env.SOURCE_GITHUB_TOKEN,
    iacRepository: process.env.IAC_REPOSITORY,
    iacRepositoryId: process.env.IAC_REPOSITORY_ID,
  });

  if (!result.valid) {
    throw new Error(`Release verification failed:\n${result.errors.join('\n')}`);
  }

  process.stdout.write(`${JSON.stringify(result.evidence)}\n`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
