# Single-container-web release runbook

Last documentation review: 2026-10-12. The live cutover state is based on the
latest recorded verification from 2026-10-08; verify Azure and GitHub state
before making operational changes.

## Purpose

One production release path for every workload on `stacks/single-container-web`
hosted in `rg-platform-production`.

| Layer | Location |
| --- | --- |
| Catalog | `environments/production.json` |
| Contract | `workloads/<application>/production.json` |
| Foundation | `foundations/single-container-web/` |
| Release stack | `stacks/single-container-web/` |
| IaC workflow | `.github/workflows/deploy-single-container-release.yml` |

Current consumers:

- `qwik-website`
- `access-control-demo`

## Source → IaC flow

1. Application repo builds and pushes
   `braddlesunravelsacr.azurecr.io/<containerRepository>:<40-sha>`.
2. Application repo dispatches IaC with a non-secret evidence payload.
3. IaC verifies payload + contract, plans with the workload planner UAMI, applies
   with the workload deployer UAMI, then verifies HTTP.

### Preferred dispatch type

```text
single-container-web-release-v2
```

`client_payload.application` is required and must match a catalog workload key.
The payload uses `schemaVersion: 2`; release metadata is grouped under `release`
to leave room for repository-owner supplied domain names:

```json
{
  "schemaVersion": 2,
  "application": "qwik-website",
  "environment": "production",
  "sourceRepository": "BraddlesUnravels/qwik-website",
  "sourceRepositoryId": "1367173842",
  "release": {
    "releaseId": "42",
    "releaseTag": "v1.0.0",
    "sourceCommitSha": "<40-character-sha>",
    "imageTag": "braddlesunravelsacr.azurecr.io/qwik-website:<40-character-sha>",
    "imageDigest": "sha256:<64-character-digest>",
    "sourceRunId": "99"
  },
  "customDomains": ["bradleylaskey.com.au", "www.bradleylaskey.com.au"]
}
```

`customDomains` is a required, nonempty string array of distinct valid hostnames.
Application repositories supply names only, never certificate IDs. Neither
domain names nor certificate IDs are configured in the IaC catalog.

Preflight discovers managed and uploaded certificates in the workload's
catalog-approved subscription, resource group, and Container Apps environment.
Only ready, unexpired certificates covering a requested hostname can be selected.
The first successfully matched domain becomes primary, preserving input order;
remaining matches become additional SNI bindings. If several usable certificates
cover a domain, the lexicographically first resource ID is chosen for stability.
A wildcard or SAN certificate can serve multiple domains.

Domains without usable matching certificates are skipped, with their names and
reasons reported in logs and the final GitHub Actions deployment summary. A
missing/empty domain array fails with no domains provided; zero usable matches
fails with no domains matching Azure certificate IDs. This release workflow
requires custom domains to be enabled in the workload contract. Azure API,
permission failures, or malformed certificate metadata block deployment; they
are not treated as missing matches.

Resolved bindings exist only in per-run release evidence, not repository
configuration. What-if and protected apply rediscover certificates and require
the selected bindings to match the plan. If availability changes the selected
bindings, start a new plan rather than silently changing the approved deployment.
Live verification uses the exact bindings applied. IaC does not create, import,
store certificate material, or manage DNS; certificate issuance and DNS validation
must already be complete.
Hostname checks accept both bare DNS names and Azure's `CN=`-prefixed certificate
subjects and alternative names.

Legacy aliases still accepted:

- `qwik-website-release-v1`
- `access-control-demo-release-v1`

Legacy event names still require the schema-version-2 payload above.

### Source triggers (application repos)

| Trigger | When | `release.releaseTag` in payload |
| --- | --- | --- |
| Version tag / published release `vX.Y.Z` | Normal audited release | `vX.Y.Z` |
| `workflow_dispatch` on `main` | Operator hotfix / replay | `main` |

Do **not** auto-deploy on every push to `main`.

Manual main deploys must still publish an immutable 40-character commit SHA image
tag. IaC verifies `main` HEAD equals `sourceCommitSha`.

## GitHub variables (IaC)

Shared environments: `production-plan`, `production`.

| Application | Plan client id var | Deploy client id var | Tenant / subscription |
| --- | --- | --- | --- |
| `qwik-website` | `QWIK_PLAN_CLIENT_ID` | `QWIK_DEPLOY_CLIENT_ID` | `QWIK_AZURE_*` (fallback `AZURE_*`) |
| `access-control-demo` | `ACCESS_CONTROL_DEMO_PLAN_CLIENT_ID` | `ACCESS_CONTROL_DEMO_DEPLOY_CLIENT_ID` | `ACCESS_CONTROL_DEMO_AZURE_*` (fallback `AZURE_*`) |

Optional: `SOURCE_GITHUB_TOKEN` when the source repository is private.

## Contract rules

- Stack must be `single-container-web`.
- Policies are **application-aware** (required plain env, allowed secret env names).
- `secretRefs` map env var → Key Vault secret **name** only.
- Secret values never pass through GitHub Actions, dispatch payloads, or Bicep parameters.
- Source repositories supply only `customDomains`; certificate IDs are discovered.
- `AZURE_CUSTOM_DOMAIN` and the verified HTTP URL use the first matched hostname.
- IaC validates certificate scope and readiness; it does not issue certificates.

## Operator foundation (privileged)

Apply once per workload with distinct names from the catalog:

```bash
az deployment sub what-if \
  --location australiaeast \
  --template-file foundations/single-container-web/main.bicep \
  --parameters \
    location=australiaeast \
    resourceGroupName=rg-platform-production \
    platformResourceGroupName=rg-platform-production \
    containerRegistryName=braddlesunravelsacr \
    application=<application> \
    logAnalyticsWorkspaceName=<from catalog> \
    containerAppsEnvironmentName=<from catalog> \
    runtimeIdentityName=<from catalog> \
    publisherIdentityName=<from catalog> \
    plannerIdentityName=<from catalog> \
    deployerIdentityName=<from catalog> \
    containerRepositoryName=<from catalog> \
    publisherOidcSubject='repo:Owner@ownerId/repo@repoId:environment:image-publish' \
    plannerOidcSubject='repo:BraddlesUnravels@103235805/iac@1323677104:environment:production-plan' \
    deployerOidcSubject='repo:BraddlesUnravels@103235805/iac@1323677104:environment:production'
```

Then:

1. Record new UAMI client IDs into GitHub variables.
2. Grant runtime identity secret-scoped `Key Vault Secrets User` on each allowed secret.
3. Issue certificates on the **new** ACA environment; configure only the domain
   names in the source repository's release payload. IaC discovers matching IDs.
4. Publish a release (tag or manual main); approve IaC production if required.
5. Cut DNS only after default FQDN health and SNI bindings succeed.

## Safety rails

- Certificate lookups require both
  `Microsoft.App/managedEnvironments/managedCertificates/read` and
  `Microsoft.App/managedEnvironments/certificates/read`. The planner's Reader
  assignment covers these; the workload deployer custom role grants them
  explicitly, without certificate writes. Existing installations must have a
  foundation operator reapply the workload foundation to update that role before
  deploying custom domains. Permission preflight checks both reads before lookup.
- Workload what-if must never Create/Modify/Delete ACR or Key Vault.
- Planner/deployer must not hold standing RG Contributor.
- Do not delete `rg-platform-production` or the shared vault during workload teardown.
- DNS (GoDaddy) stays manual; provide exact record diffs only.

## Live HTTP verification

Every application uses the same bounded HTTP readiness check for its configured
health endpoint. Qwik also checks `/` and `/projects/access-control-demo`.
Each endpoint must return HTTP 200 without following redirects; a successful
health check does not skip the remaining smoke checks.

HTTP errors (including temporary 404s), connection failures, and timeouts are
retried up to 30 times per endpoint with five seconds between attempts. All
HTTP checks share a 300-second deadline; each request is limited to ten seconds
with a five-second connection timeout. Persistent failures still fail the job.
Diagnostics identify the exact URL, HTTP status, and curl exit code without
logging response bodies, which may contain application data.

A verification failure happens after apply and does not roll back the deployed
image automatically. Investigate the failing URL and release evidence rather
than treating a failed workflow as proof that no deployment occurred. Start a
new source release dispatch after fixing the verifier; rerunning an old workflow
uses its original IaC commit.
