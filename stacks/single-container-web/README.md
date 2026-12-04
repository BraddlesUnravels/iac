# Stack: single-container-web

Production release stack for one external Azure Container App.

**Consumers:** `qwik-website`, `access-control-demo`  
**Contracts:** `workloads/<application>/production.json`  
**Deploy workflow:** `.github/workflows/deploy-single-container-release.yml`

This stack is the supported production path for all single-container web apps.
Prototype stacks under `next-supabase` and `qwik-elysia-postgres` are not
production paths.

## Prerequisites

1. Shared platform ACR deployed (`platform/`, see [../../docs/operations.md](../../docs/operations.md)).
2. Workload foundation applied (`foundations/single-container-web/`) so the
   Container Apps environment, runtime pull identity, and ACR repository roles exist.
3. Image published to the approved ACR repository as a full 40-character Git SHA tag.
4. The release workflow requires custom domains to be enabled and a nonempty
   hostname array from the source repository. At least one hostname must match a
   ready certificate in the approved environment; IaC discovers IDs from Azure.
   The stack binds existing certificates and does not invent DNS.

## Resources

- One Container App (external ingress)
- Optional primary + additional sticky custom domain bindings (`SniEnabled`)
- User-assigned runtime identity for registry pull
- Non-secret env from the workload contract
- Secret env from Key Vault references (`secretRefs`), resolved at runtime by the runtime identity
- `AZURE_CUSTOM_DOMAIN` injected for the first successfully matched hostname

No database, Key Vault, or ACR control-plane resources are created here.

## Inputs (high level)

Rendered by `scripts/render-workload-parameters.mjs` from:

- trusted environment catalog (`environments/production.json`)
- workload contract
- immutable image tag + digest evidence
- verified `customDomains` release array and per-run Azure-discovered bindings

Application repositories never supply subscription IDs, resource group IDs,
certificate IDs, or secret values as deployment targets through this stack.
Certificate IDs are discovered within the catalog-approved subscription,
resource group, and Container Apps environment, not configured in this repository.

## Deploy path

Production deploys go through the guarded release script/workflow (plan →
protected apply → HTTP verify), not ad-hoc `az deployment` from a laptop.

Local validation only:

```bash
npm run validate
npm run validate:bicep
```

Operator runbook:
[../../docs/workloads/qwik-website-runbook.md](../../docs/workloads/qwik-website-runbook.md).

## Notes

- Prefer digest deployment after registry resolution; never deploy `latest`.
- Custom domain hostnames come from the release payload. The first successfully
  matched domain is primary; unmatched domains are skipped and reported. No
  domains or no matches fail the release. The contract sets `customDomain.enabled`.
- Secret references (`secretRefs`) map env var names to Key Vault secret names. The
  secret names must exactly match the catalog `allowedSecretNames`, and the env var
  names must be on the stack's approved secret env list in `scripts/validate-contract.mjs`.
  The stack only stores a Key Vault reference on the Container App. The secret value
  never passes through GitHub or the rendered parameters.
- Before deploying, the secret must exist in the catalog `keyVaultName`, and the runtime
  identity must hold `Key Vault Secrets User` on it. If either is missing, the revision
  fails to provision.
