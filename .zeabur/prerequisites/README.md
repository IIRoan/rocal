# Solace deployment prerequisites

These manifests define Solace's namespace, services, network policies, application Ingresses, native Builds and release-controller permissions. Administrators apply them separately from the workload stages. Global Helm configuration, Flux controllers/access, storage classes, shared ingress controllers, tunnel services and cluster admission policies are owned by the private [IIRoan/zeabur](https://github.com/IIRoan/zeabur) repository.

The frontend build reads Chainguard pull credentials from the existing `chainguard-registry` Secret through `spec.output.pushSecretRef`. Label that Secret `builder.zeabur.com/push-credentials=true` so the builder can read it. Its job combines those credentials with the scoped Zot push token.

Review server-side diffs and preserve the existing field owners, Secret references, volume bindings and resource names. Apply only the resources changed by the deployment. Never reinitialize the live release-image ConfigMap or retarget Stalwart's active Build while applying unrelated prerequisites.

The private repository configures Flux to read this repository's protected default branch. Shared Solace workloads reconcile first, then Stalwart A, then B, with peer-readiness protection between mail replicas. API and notification images are delegated to native Zeabur/Keel updates. The frontend release controller waits for complete API and notification rollouts of the same Git revision before changing the frontend image.

Frontend Build notifications and its `keel.sh/policy` annotation must be absent, and its Flux `ssa: Ignore` delegation must remain. On existing installations where the release CronJob is also delegated with `ssa: Ignore`, update its immutable script ConfigMap reference explicitly. Keep the previous ConfigMap for rollback.

## Apply the Stalwart settings

The [`stalwart-config`](../solace-mail/stalwart-config/) CronJob applies `plan.ndjson` through the `stalwart-management` Service every hour and then reloads the settings on both replicas. It has no rights in the cluster. Its Stalwart API key holds only the permissions in `api-key.json`, works only from the pod network and cannot read mail, accounts, roles or logs. Its pods wait until the `stalwart-config` Secret exists, so nothing is applied before then.

Compare the live settings with the plan before the first run. Each property in the plan replaces the live one completely, and listeners, webhooks and alerts that the plan does not list are deleted. With an administrator's API key in `STALWART_ADMIN_TOKEN`, save the live settings in the plan's format:

```sh
{ printf '%s\n' "$STALWART_ADMIN_TOKEN"; jq -r .object .zeabur/solace-mail/stalwart-config/plan.ndjson | sort -u; } |
  kubectl -n solace-mail exec -i deploy/stalwart-a -c stalwart -- sh -c '
    IFS= read -r STALWART_TOKEN; export STALWART_TOKEN
    stalwart-cli --url "http://$(hostname -i):8080" snapshot --allow-unresolved Tenant,Directory,SymmetricKey,Certificate $(cat)' > live.ndjson
```

Apply the `stalwart-management` Service from [networking](networking/), then create the key and store it:

```sh
key=$({ printf '%s\n' "$STALWART_ADMIN_TOKEN"; cat .zeabur/solace-mail/stalwart-config/api-key.json; } |
  kubectl -n solace-mail exec -i deploy/stalwart-a -c stalwart -- sh -c '
    IFS= read -r STALWART_TOKEN; export STALWART_TOKEN
    stalwart-cli --url "http://$(hostname -i):8080" create ApiKey --stdin' |
  sed -n 's/^ *Secret: //p')
test -n "$key" && printf %s "$key" |
  kubectl -n solace-mail create secret generic stalwart-config --from-file=STALWART_TOKEN=/dev/stdin --dry-run=client -o yaml |
  kubectl apply --server-side -f -
```

The same commands rotate the key; afterwards delete the previous one from the administrator's API keys in Stalwart, which allows five per account. A plan with a new object type needs more permissions: add them to `api-key.json` and rotate the key before merging.

```sh
# Apply now
job=stalwart-config-$(date +%s)
kubectl -n solace-mail create job --from=cronjob/stalwart-config "$job"
kubectl -n solace-mail logs -f "job/$job" -c apply
# Pause; Flux undoes a patch without this field manager
kubectl -n solace-mail patch cronjob stalwart-config --field-manager=flux-client-side-apply -p '{"spec":{"suspend":true}}'
```

A failed run shows only in `kubectl -n solace-mail get jobs`. It never reloads, but the settings before the failing one are already stored and take effect at the next reload or restart, so fix or revert the plan. Removing a property from the plan keeps its last value. Changed listeners and trusted proxy networks take effect after a restart of each replica.

## Report completed production rollouts to GitHub

The [production status reporter](production-status/) uses the cluster's existing GitHub App in `builder-system`. Its installation needs Commit statuses write access to this repository. After Flux applies the release controller that records the approved revision and images on the frontend, review the reporter's server-side diff and apply it with `kubectl apply --server-side --field-manager=zeabur-kubernetes-agent -k .zeabur/prerequisites/production-status`. The reporter posts one `zeabur/production` success when all three approved images have completed their rollouts.

## Recover an image rollout

Suspend the release CronJob through its current owner and wait for its in-flight Job to finish before rolling back the frontend or Stalwart. API and notifications use Keel independently; disable their auto-deployment before restoring an earlier image. For Stalwart, restore the failing replica's pin first and verify it before changing its peer.

Verify the website, API health, authentication CORS preflight, JMAP and both MX STARTTLS listeners. Correct the pending source revision before resuming the release controller, so it cannot immediately redeploy the failed image.
