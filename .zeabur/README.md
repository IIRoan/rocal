# Solace on Zeabur

This directory contains Solace's Kubernetes configuration for Zeabur OSS. It includes workload manifests, staged mail deployments and administrator-applied platform prerequisites. The shared platform and retained recovery workloads have separate lifecycles.

| Path | Purpose |
| --- | --- |
| [solace-mail/](solace-mail/) | Application workloads, databases, mail gateways and storage |
| [bootstrap/](bootstrap/) | Administrator-applied namespaces, storage, networking, RBAC and Flux setup |
| [tunnels/](tunnels/) | Cloudflare tunnel routing |

## Configuration and recovery

Credential values, private keys, tunnel credentials and backup encryption keys belong in external operational storage and Kubernetes Secrets. The manifests reference them; they do not supply their contents. CA certificates in ConfigMaps are public trust anchors.

Use the manifests to determine configuration dependencies. Keep installation-specific credential inventories, host setup and recovery procedures in the private operator runbook. Restore persistent data and its required keys before directing traffic to a replacement installation. Preserve existing volume bindings and retained recovery resources.

The [bootstrap procedure](bootstrap/README.md) describes initial Flux setup. Bootstrap files are excluded from the workload Git source and require separate administrator review. Changes to host networking, platform Helm releases and database recovery are separate operations from application releases.

## Releases

Flux reads the protected default branch. The shared workload stage reconciles first, followed by Stalwart A and then B. The mail rollout requires a healthy peer and a full readiness window before the next replica advances. The [release workflow](../.github/workflows/solace-production.yml) records affected image requests; the release controller selects immutable images built by Zeabur.

The live API and notifications Builds also watch the default branch through Zeabur. They may rebuild after a merge even when the selective release planner requests only Stalwart. Preserve the existing delegation of these application images when changing gateway configuration.

Third-party images are pinned in the manifests. Changes require compatibility checks for entrypoints, security contexts, persistent data and readiness probes. Registry credentials must be available to both cluster pulls and CI. Monitor their expiry and rotate them through the private operator process.

The production Stalwart image has its own Docker healthcheck against data-store readiness, including the PROXY header required by its loopback listener. Kubernetes uses the separately declared readiness probes to control routing. The gateway CI image runs a finite test suite and explicitly disables a periodic Docker healthcheck.

## Validate changes

Review the selected Git revision and server-side diff using the live Flux substitutions before applying changes. Check the current cluster context and preserve existing field ownership.

```sh
kubectl config current-context
kubectl -n solace-gitops get gitrepository,kustomizations
kubectl -n solace-mail get deployments
kubectl -n solace-mail get endpointslices -l kubernetes.io/service-name=mail-live
```

After a rollout, verify both mail replicas, public API health, JMAP discovery and STARTTLS on both MX endpoints. A successful build alone does not establish that a deployment is healthy.

If a mail rollout fails, retain the healthy peer and follow the [image recovery procedure](bootstrap/README.md#recover-an-image-rollout). Keep backup credentials, data and private recovery records outside this repository.
