# Zeabur image updates

The daily inventory Job discovers namespaces labeled `zeabur.com/project=true` and reports the active Deployments, StatefulSets, DaemonSets and CloudNativePG clusters in each. Bind `zeabur-project-workload-reader` in new project namespaces to enable workload inventory there.

The other Jobs run in this order in the Europe/Amsterdam time zone.

| Time | Target | Policy |
|---|---|---|
| 06:00 | All project namespaces | Inventory workload readiness, images and ownership |
| 06:10 | `demo/postgres` | Report PostgreSQL minor releases and same-version image rebuilds |
| 06:20 | `ente/ente-db` | Report PostgreSQL minor releases and same-version image rebuilds |
| 06:30 | `demo/error-pages` | Apply newer NGINX 1.31 Alpine Slim patches after three days, verify the rollout and service endpoint, and restore the prior image if validation fails |
| 06:40 | `ente/ente-web` | Compare the official web image and verify the running frontend and API |
| 06:50 | Solace app and mail PostgreSQL | Report PostgreSQL minor releases and same-version image rebuilds |

The Ente web image uses a rolling upstream tag. Test the candidate in an isolated pod using the deployed web configuration, then pass its exact digest as the second argument to an Ente rollout Job. Grant the Job's account temporary patch access to the named Deployment. The Job verifies that upstream still resolves to the tested digest and runs a public web, JavaScript and API check before and after the rollout.

Flux and Keel workloads use their existing release paths. CloudNativePG promotion and Redis Sentinel release sequencing require separate rollout policies.

The existing cluster Discord receiver alerts on failed Jobs, including runs that never start a container. A newer successful run of the same CronJob and operation clears the earlier failure. A scheduled check and a manual promotion are distinct operations. End manual promotion Job names with `-promote` or `-promote-<attempt>` so their retries are matched together.

Apply the pilot from the repository root with the cluster operator context.

```sh
kubectl apply --server-side --field-manager=zeabur-image-check -k .zeabur/ops/image-updates
kubectl -n zeabur-ops get cronjobs,jobs
```

For a failed check, inspect the Job conditions and then look at the checker logs if the container started.

```sh
kubectl -n zeabur-ops describe job "$JOB_NAME"
kubectl -n zeabur-ops logs "job/$JOB_NAME"
```
