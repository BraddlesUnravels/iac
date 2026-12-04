#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const hostnamePattern =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const certificateIdPattern =
  /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[^/]+\/providers\/Microsoft\.App\/managedEnvironments\/[^/]+\/(?:managedCertificates|certificates)\/[a-z0-9._-]+$/i;

export const validateCustomDomains = ({
  customDomains,
  catalog,
  application,
  enabled,
}) => {
  const errors = [];
  const workload = Object.hasOwn(catalog.workloads, application)
    ? catalog.workloads[application]
    : undefined;

  if (!workload) {
    return { valid: false, errors: [`Unknown application: ${application}`] };
  }

  if (
    !Array.isArray(customDomains) ||
    customDomains.some(
      (domain) => typeof domain !== 'string' || !hostnamePattern.test(domain),
    )
  ) {
    errors.push('customDomains must be an array of valid hostnames');
  }
  if (errors.length > 0) {
    return { valid: false, errors };
  }

  if (customDomains.length === 0) {
    errors.push('No domains provided');
  }
  if (
    new Set(customDomains.map((domain) => domain.toLowerCase())).size !==
    customDomains.length
  ) {
    errors.push('customDomains contains duplicate hostnames');
  }
  if (enabled !== undefined && enabled !== (customDomains.length > 0)) {
    errors.push('Custom-domain intent does not match the release payload');
  }

  return { valid: errors.length === 0, errors };
};

const certificateInScope = (id, catalog, application) => {
  const workload = catalog.workloads[application];
  const prefix =
    `/subscriptions/${catalog.azure.subscriptionId}` +
    `/resourceGroups/${workload.resourceGroup}` +
    '/providers/Microsoft.App/managedEnvironments/' +
    `${workload.containerAppsEnvironmentName}/`;
  return typeof id === 'string' && certificateIdPattern.test(id) &&
    id.toLowerCase().startsWith(prefix.toLowerCase());
};

const hostnameMatches = (domain, subject) => {
  if (typeof subject !== 'string') {
    return false;
  }
  const hostname = domain.toLowerCase();
  const certificateHostname = subject.trim().replace(/^CN=/i, '').toLowerCase();
  return (
    hostname === certificateHostname ||
    (certificateHostname.startsWith('*.') &&
      hostname.slice(hostname.indexOf('.') + 1) === certificateHostname.slice(2))
  );
};

const bindingIdentity = (bindings) =>
  JSON.stringify(bindings.map(({ name, certificateId }) => [name, certificateId.toLowerCase()]));

export const resolveCustomDomains = ({ evidence, certificates, catalog }) => {
  const input = validateCustomDomains({ ...evidence, catalog });
  if (!input.valid) {
    return { ...input, bindings: [], skipped: [] };
  }
  if (!Array.isArray(certificates)) {
    return { valid: false, errors: ['Azure certificate list must be an array'], bindings: [], skipped: [] };
  }
  if (certificates.some((item) => {
    const properties = item?.properties;
    if (typeof item?.id !== 'string' || !properties ||
      typeof properties !== 'object' || Array.isArray(properties)) {
      return true;
    }
    return ['subjectName', 'provisioningState', 'expirationDate'].some(
      (field) => properties[field] != null && typeof properties[field] !== 'string',
    ) ||
      (properties.valid != null && typeof properties.valid !== 'boolean') ||
      (properties.subjectAlternativeNames != null &&
        (!Array.isArray(properties.subjectAlternativeNames) ||
          properties.subjectAlternativeNames.some((subject) => typeof subject !== 'string')));
  })) {
    return { valid: false, errors: ['Azure certificate list contains malformed certificate metadata'], bindings: [], skipped: [] };
  }

  const candidates = certificates
    .filter(({ id }) => certificateInScope(id, catalog, evidence.application))
    .sort((a, b) => a.id.toLowerCase().localeCompare(b.id.toLowerCase()));
  const bindings = [];
  const skipped = [];
  const now = Date.now();
  for (const name of evidence.customDomains) {
    const matches = candidates.filter(({ properties }) => [
      properties.subjectName,
      ...(properties.subjectAlternativeNames ?? []),
    ].some((subject) => hostnameMatches(name, subject)));
    const certificate = matches.find(({ properties }) =>
      properties.provisioningState === 'Succeeded' &&
      properties.valid !== false &&
      (properties.expirationDate === undefined || Date.parse(properties.expirationDate) > now));
    if (certificate) {
      bindings.push({ name, certificateId: certificate.id });
    } else {
      skipped.push({
        name,
        reason: matches.length === 0
          ? 'No matching certificate found in the approved Azure environment'
          : 'Matching certificates are not ready, are invalid, or have an expired/invalid expiration date',
      });
    }
  }
  return {
    valid: bindings.length > 0,
    errors: bindings.length > 0 ? [] : ['No domains match Azure certificate IDs with ready, valid certificates'],
    bindings,
    skipped,
  };
};

export const validateResolvedCustomDomains = ({ evidence, catalog, enabled }) => {
  const input = validateCustomDomains({ ...evidence, catalog, enabled });
  if (!input.valid) {
    return input;
  }
  const resolution = evidence.domainResolution;
  if (!Array.isArray(resolution?.bindings) || !Array.isArray(resolution?.skipped)) {
    return { valid: false, errors: ['Domain certificates must be resolved from Azure before deployment'] };
  }
  const { bindings, skipped } = resolution;
  const errors = [];
  if (bindings.length === 0) {
    errors.push('No domains match Azure certificate IDs with ready, valid certificates');
  }
  if (bindings.some((binding) =>
    typeof binding?.name !== 'string' || !certificateInScope(binding.certificateId, catalog, evidence.application))) {
    errors.push('Resolved certificates must belong to the approved subscription, resource group, and Container Apps environment');
  }
  if (skipped.some((item) => typeof item?.name !== 'string' ||
    typeof item.reason !== 'string' || !item.reason)) {
    errors.push('Skipped domains must include a name and a reason');
  }
  const boundNames = bindings.map((binding) => binding?.name);
  const skippedNames = skipped.map((item) => item?.name);
  if (boundNames.length + skippedNames.length !== evidence.customDomains.length ||
    new Set([...boundNames, ...skippedNames]).size !== evidence.customDomains.length ||
    JSON.stringify(boundNames) !== JSON.stringify(evidence.customDomains.filter((name) => boundNames.includes(name))) ||
    JSON.stringify(skippedNames) !== JSON.stringify(evidence.customDomains.filter((name) => skippedNames.includes(name)))) {
    errors.push('Resolved and skipped domains must partition the requested domains in their original order');
  }
  return { valid: errors.length === 0, errors };
};

const main = async () => {
  const [evidencePath, catalogPath, contractPath, certificatesPath] = process.argv.slice(2);
  if (!evidencePath || !catalogPath || !contractPath) {
    throw new Error(
      'Usage: validate-custom-domains.mjs <evidence.json> <environment.json> <workload.json> [azure-certificates.json]',
    );
  }
  const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
  const [evidence, catalog, contract] = await Promise.all(
    [evidencePath, catalogPath, contractPath].map(readJson),
  );
  if (evidence.application !== contract.application) {
    throw new Error('Release evidence application does not match the workload contract');
  }
  const input = {
    ...evidence,
    catalog,
    application: contract.application,
    enabled: contract.customDomain.enabled,
  };
  const result = validateCustomDomains(input);
  if (!result.valid) {
    throw new Error(result.errors.join('\n'));
  }
  if (evidence.domainResolution !== undefined) {
    const resolved = validateResolvedCustomDomains({ evidence, catalog, enabled: contract.customDomain.enabled });
    if (!resolved.valid) {
      throw new Error(resolved.errors.join('\n'));
    }
  }
  if (certificatesPath) {
    const resolution = resolveCustomDomains({ evidence, certificates: await readJson(certificatesPath), catalog });
    const domainResolution = { bindings: resolution.bindings, skipped: resolution.skipped };
    process.stdout.write(`${JSON.stringify({ ...evidence, domainResolution })}\n`);
    for (const skipped of resolution.skipped) {
      console.error(`Skipped invalid domain ${skipped.name}: ${skipped.reason}`);
    }
    if (!resolution.valid) {
      throw new Error(resolution.errors.join('\n'));
    }
    if (evidence.domainResolution &&
      bindingIdentity(evidence.domainResolution.bindings) !== bindingIdentity(resolution.bindings)) {
      throw new Error('Domain certificate bindings changed since planning; run a new plan before deployment');
    }
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
