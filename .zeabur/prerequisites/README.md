# Solace deployment prerequisites

These manifests define Solace's namespace, services, network policies, application Ingresses, native Builds and release-controller permissions. Administrators apply them separately from the workload stages. Global Helm configuration, Flux controllers/access, storage classes, shared ingress controllers, tunnel services and cluster admission policies are owned by the private [IIRoan/zeabur](https://github.com/IIRoan/zeabur) repository.

Review server-side diffs and preserve the existing field owners, Secret references, volume bindings and resource names. Apply only the resources changed by the deployment. Never reinitialize the live release-image ConfigMap or retarget Stalwart's active Build while applying unrelated prerequisites.

The private repository configures Flux to read this repository's protected default branch. Shared Solace workloads reconcile first, then Stalwart A, then B, with peer-readiness protection between mail replicas. API and notification images are delegated to native Zeabur/Keel updates. The frontend release controller waits for complete API and notification rollouts of the same Git revision before changing the frontend image.

Frontend Build notifications and its `keel.sh/policy` annotation must be absent, and its Flux `ssa: Ignore` delegation must remain. On existing installations where the release CronJob is also delegated with `ssa: Ignore`, update its immutable script ConfigMap reference explicitly. Keep the previous ConfigMap for rollback.

## Report completed production rollouts to GitHub

The [production status reporter](production-status/) uses the cluster's existing GitHub App in `builder-system`. Its installation needs Commit statuses write access to this repository. An administrator can apply this prerequisite separately with `kubectl apply --server-side -k .zeabur/prerequisites/production-status` after reviewing the diff. The reporter watches the API, notifications and frontend workloads. Once all three finish the same revision, it posts a single `zeabur/production` success on that commit. The success records the completed rollout and stays green if a workload later becomes unavailable.

## Recover an image rollout

Suspend the release CronJob through its current owner and wait for its in-flight Job to finish before rolling back the frontend or Stalwart. API and notifications use Keel independently; disable their auto-deployment before restoring an earlier image. For Stalwart, restore the failing replica's pin first and verify it before changing its peer.

Verify the website, API health, authentication CORS preflight, JMAP and both MX STARTTLS listeners. Correct the pending source revision before resuming the release controller, so it cannot immediately redeploy the failed image.
