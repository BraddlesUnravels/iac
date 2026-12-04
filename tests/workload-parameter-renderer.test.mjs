import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { renderWorkloadParameters } from '../scripts/render-workload-parameters.mjs';

const readFixture = async (name) =>
  JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const evidence = {
  sourceCommitSha: 'a'.repeat(40),
  releaseId: 1,
  imageDigest: `sha256:${'b'.repeat(64)}`,
  customDomains: ['www.braddlesunravels.online', 'braddlesunravels.online'],
  domainResolution: {
    bindings: [
      {
        name: 'www.braddlesunravels.online',
        certificateId: '/subscriptions/eb1b0038-3a72-459d-884c-ba2820dc53cc/resourceGroups/rg-platform-production/providers/Microsoft.App/managedEnvironments/acae-qwik-website-production/managedCertificates/mc-qwik-www-braddlesunravels-online',
      },
      {
        name: 'braddlesunravels.online',
        certificateId: '/subscriptions/eb1b0038-3a72-459d-884c-ba2820dc53cc/resourceGroups/rg-platform-production/providers/Microsoft.App/managedEnvironments/acae-qwik-website-production/managedCertificates/mc-qwik-apex-braddlesunravels-online',
      },
    ],
    skipped: [],
  },
};

test('should render Key Vault secret references for qwik secret env vars', async () => {
  const parameters = renderWorkloadParameters({
    contract: await readFixture('workload.qwik-valid.json'),
    catalog: await readFixture('environment.with-qwik.json'),
    evidence,
    digestReference: 'example.azurecr.io/qwik-website@sha256:abc',
  }).parameters;

  assert.deepEqual(parameters.keyVaultSecretRefs.value, [
    {
      name: 'qwik-demo-general-access-code',
      keyVaultUrl:
        'https://kv-acd-prod-braddles.vault.azure.net/secrets/qwik-demo-general-access-code',
    },
  ]);
  assert.deepEqual(parameters.secretEnvVars.value, [
    { name: 'ACA_GENERAL_ACCESS_CODE', secretRef: 'qwik-demo-general-access-code' },
  ]);
  assert.ok(
    parameters.nonsecretEnvVars.value.every(
      ({ name }) => name !== 'ACA_GENERAL_ACCESS_CODE',
    ),
  );
  assert.equal(parameters.customDomainName.value, 'www.braddlesunravels.online');
  assert.equal(parameters.customDomainCertificateId.value, evidence.domainResolution.bindings[0].certificateId);
  assert.deepEqual(parameters.additionalCustomDomains.value, [
    {
      name: 'braddlesunravels.online',
      certificateId:
        '/subscriptions/eb1b0038-3a72-459d-884c-ba2820dc53cc/resourceGroups/rg-platform-production/providers/Microsoft.App/managedEnvironments/acae-qwik-website-production/managedCertificates/mc-qwik-apex-braddlesunravels-online',
    },
  ]);
});

test('should render empty secret parameters when a workload has no secret refs', async () => {
  const contract = await readFixture('workload.qwik-valid.json');
  contract.secretRefs = {};

  const parameters = renderWorkloadParameters({
    contract,
    catalog: await readFixture('environment.with-qwik.json'),
    evidence,
    digestReference: 'example.azurecr.io/qwik-website@sha256:abc',
  }).parameters;

  assert.deepEqual(parameters.keyVaultSecretRefs.value, []);
  assert.deepEqual(parameters.secretEnvVars.value, []);
});

test('should use the first matched domain as primary and exclude skipped domains', async () => {
  const certificateId = evidence.domainResolution.bindings[0].certificateId;
  const certificatePrefix = certificateId.slice(
    0, certificateId.lastIndexOf('/') + 1,
  );
  const domains = ['main.example.com', 'third.example.com', 'second.example.com'];
  const certificates = ['main', 'third', 'second'].map((name) => `${certificatePrefix}${name}`);
  const parameters = renderWorkloadParameters({
    contract: await readFixture('workload.qwik-valid.json'),
    catalog: await readFixture('environment.with-qwik.json'),
    evidence: {
      ...evidence,
      customDomains: ['missing.example.com', ...domains],
      domainResolution: {
        bindings: domains.map((name, index) => ({ name, certificateId: certificates[index] })),
        skipped: [{ name: 'missing.example.com', reason: 'No matching certificate' }],
      },
    },
    digestReference: 'example.azurecr.io/qwik-website@sha256:abc',
  }).parameters;
  assert.equal(parameters.customDomainName.value, domains[0]);
  assert.equal(parameters.customDomainCertificateId.value, certificates[0]);
  assert.deepEqual(parameters.additionalCustomDomains.value, [
    { name: domains[1], certificateId: certificates[1] },
    { name: domains[2], certificateId: certificates[2] },
  ]);
});

test('should reject missing domains, unresolved domains, and disabled domain contracts', async () => {
  const contract = await readFixture('workload.qwik-valid.json');
  const catalog = await readFixture('environment.with-qwik.json');
  const render = (releaseEvidence) => renderWorkloadParameters({
    contract, catalog, evidence: releaseEvidence, digestReference: 'example.azurecr.io/app@sha256:abc',
  }).parameters;
  const empty = { ...evidence, customDomains: [] };
  assert.throws(() => render(empty), /No domains provided/);
  assert.throws(() => render({ ...evidence, domainResolution: undefined }), /resolved from Azure/);
  contract.customDomain.enabled = false;
  assert.throws(() => render(evidence), /intent does not match/);
});
