# Zeabur image updates

The daily inventory Job discovers namespaces labeled `zeabur.com/project=true` and reports the active Deployments, StatefulSets, DaemonSets and CloudNativePG clusters in each. Bind `zeabur-project-workload-reader` in new project namespaces to enable workload inventory there.

The other Jobs run in this order in the Europe/Amsterdam time zone.

| Time | Target | Policy |
|---|---|---|
| 06:00 | All project namespaces | Inventory workload readiness, images and ownership |
| 06:05 | Stalwart, Redis, HAProxy, Traefik, Cloudflared and SeaweedFS | Report new releases for review through the owning controller |
| 06:10 | `demo/postgres` | Apply the next minor release in the same major and image family after three days if upstream migration notes require no action and backups and health checks pass |
| 06:20 | `ente/ente-db` | Report PostgreSQL releases for review while recovery storage is being verified |
| 06:30 | `demo/error-pages` | Suspended after migration to Zeabur OSS 0.3.3 native image updates |
| 06:40 | `ente/ente-web` | Compare the official web image and verify the running frontend and API |
| 06:50 | Solace app and mail PostgreSQL | Report PostgreSQL minor releases and same-version image rebuilds |

The Ente web image uses a rolling upstream tag. Test the candidate in an isolated pod using the deployed web configuration, then pass its exact digest as the second argument to an Ente rollout Job using the `zeabur-ente-image-rollout-once` account. Grant that account temporary patch access to the named Deployment. The Job verifies that upstream still resolves to the tested digest and runs a public web, JavaScript and API check before and after the rollout.

Flux and Keel workloads use their existing release paths. The Stalwart tracker shows a patch in the installed series first and also lists the newest upstream version. Custom builds, changes of release series, skipped PostgreSQL releases and migration instructions require review. Automatic PostgreSQL promotion changes only the image pin and waits for the operator to report the candidate healthy. A failed database rollout leaves the data and recovery points available for manual recovery.

The existing cluster Discord receiver alerts on failed Jobs, including runs that never start a container. A newer successful run of the same CronJob and operation clears the earlier failure. A scheduled check and a manual promotion are distinct operations. End manual promotion Job names with `-promote` or `-promote-<attempt>` so their retries are matched together.

The status ConfigMap keeps the installed and available versions, next eligible window, review reason and most recent validated update for each tracked service.

Zeabur OSS 0.3.3 runs the official upstream dashboard image. `demo/error-pages` uses its native Automatic updates setting with `docker.io/nginxinc/nginx-unprivileged:1.31-alpine-slim`, the same-tag policy and daily polling at 05:00 UTC. The rolling tag follows NGINX 1.31 Alpine Slim patch builds. The former NGINX CronJob is suspended so Keel owns its image. The schedule displays as 06:00 in Amsterdam in winter and 07:00 in summer.

`native-notifications.yaml` registers the demo project's Discord channel for deployment failures and crash loops. Its `demo/zeabur-notify-updates-discord` Secret uses the existing cluster Discord destination. Zeabur 0.3.3 supplies rollout failure alerts for Deployments. Automatic rollback and equivalent StatefulSet/DaemonSet alerts remain upstream follow-ups #1014 and #1015.

CloudNativePG databases retain their existing guarded jobs because native image updates cover workload controllers. Flux-managed Solace workloads retain their release controller. Ente's rolling images retain review checks because a same-tag update can include a breaking application release.

```sh
kubectl -n zeabur-ops get cm zeabur-image-update-status -o json |
  jq -r '(["SERVICE","STATE","POLICY","INSTALLED","AVAILABLE","LATEST UPSTREAM","WINDOW","LAST UPDATE"] | @tsv),
    (.data | map(fromjson) | sort_by(.target)[] |
      [.target,.state,.policy,.installed,.available,.newest_upstream,.window,.last_update.at] | @tsv)'
```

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
