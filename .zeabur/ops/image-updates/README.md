# Zeabur image update checks

The `zeabur-ops` CronJobs check the demo and Ente CloudNativePG images at 06:10 and 06:20 Europe/Amsterdam. Each Job compares the configured digest with the image for the newest upstream PostgreSQL minor release in the same major and image family. A different digest can also be a rebuild of the same release.

The service account can read the two named Cluster objects. The jobs run in report-only mode and the existing cluster Discord receiver alerts on failed Jobs, including runs that never start a container.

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
