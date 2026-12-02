# Solace deployment prerequisites

These manifests define Solace's namespace, services, network policies, application Ingresses, native Builds and release-controller permissions. Administrators apply them separately from the workload stages. Global Helm configuration, Flux controllers/access, storage classes, shared ingress controllers, tunnel services and cluster admission policies are owned by the private [IIRoan/zeabur](https://github.com/IIRoan/zeabur) repository.

The frontend build reads Chainguard pull credentials from the existing `chainguard-registry` Secret through `spec.output.pushSecretRef`. Label that Secret `builder.zeabur.com/push-credentials=true` so the builder can read it. Its job combines those credentials with the scoped Zot push token.

Review server-side diffs and preserve the existing field owners, Secret references, volume bindings and resource names. Apply only the resources changed by the deployment. Never reinitialize the live release-image ConfigMap or retarget Stalwart's active Build while applying unrelated prerequisites.

The private repository configures Flux to read this repository's protected default branch. Shared Solace workloads reconcile first, then Stalwart A, then B, with peer-readiness protection between mail replicas. API and notification images are delegated to native Zeabur/Keel updates. The frontend release controller waits for complete API and notification rollouts of the same Git revision before changing the frontend image.

Frontend Build notifications and its `keel.sh/policy` annotation must be absent, and its Flux `ssa: Ignore` delegation must remain. On existing installations where the release CronJob is also delegated with `ssa: Ignore`, update its immutable script ConfigMap reference explicitly. Keep the previous ConfigMap for rollback.

## Report completed production rollouts to GitHub

The [production status reporter](production-status/) uses the cluster's existing GitHub App in `builder-system`. Its installation needs Commit statuses write access to this repository. After Flux applies the release controller that records the approved revision and images on the frontend, review the reporter's server-side diff and apply it with `kubectl apply --server-side --field-manager=zeabur-kubernetes-agent -k .zeabur/prerequisites/production-status`. The reporter posts one `zeabur/production` success when all three approved images have completed their rollouts.

## Recover an image rollout

Suspend the release CronJob through its current owner and wait for its in-flight Job to finish before rolling back the frontend or Stalwart. API and notifications use Keel independently; disable their auto-deployment before restoring an earlier image. For Stalwart, restore the failing replica's pin first and verify it before changing its peer.

Verify the website, API health, authentication CORS preflight, JMAP and both MX STARTTLS listeners. Correct the pending source revision before resuming the release controller, so it cannot immediately redeploy the failed image.
