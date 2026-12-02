import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { backendsReady, completedRelease, postSuccess, watchFrontend, type Workload } from "../.zeabur/prerequisites/production-status/report.mts";

const sha = "a".repeat(40);
const image = `zot.zot.svc:5000/solace-mail/frontend:master-1234-aaaaaaa@sha256:${"1".repeat(64)}`;
const release = {
  revision: sha, frontend: image, api: "example.test/api:test", notifications: "example.test/notifications:test",
};

function workload(override: Workload["status"] = {}, container = { name: "frontend", image }) {
  return {
    metadata: {
      generation: 7,
      annotations: { "solace.onl/release": JSON.stringify(release) },
    },
    spec: {
      replicas: 2,
      template: { spec: { containers: [container] } },
    },
    status: {
      observedGeneration: 7,
      replicas: 2,
      updatedReplicas: 2,
      readyReplicas: 2,
      availableReplicas: 2,
      currentRevision: "new",
      updateRevision: "new",
      ...override,
    },
  };
}

test("verify the controller's approved images and completed rollouts", async () => {
  assert.deepEqual(completedRelease(workload()), release);
  for (const status of [{ observedGeneration: 6 }, { currentRevision: "old" }, { availableReplicas: 1 }]) {
    assert.equal(completedRelease(workload(status)), undefined);
  }
  const manual = workload();
  manual.spec.template.spec.containers[0].image += "-manual";
  assert.equal(completedRelease(manual), undefined);
  const legacy: Workload = workload();
  delete legacy.metadata.annotations;
  assert.equal(completedRelease(legacy), undefined);

  const api = workload({}, { name: "api", image: release.api });
  const notifications = workload({}, { name: "worker", image: release.notifications });
  const read = async (path: string) => path.endsWith("/solace-api") ? api : notifications;
  assert.equal(await backendsReady(read, release), true);
  notifications.status.terminatingReplicas = 1;
  assert.equal(await backendsReady(read, release), false);
  notifications.status.terminatingReplicas = 0;
  api.spec.template.spec.containers[0].image += "-manual";
  assert.equal(await backendsReady(read, release), false);
});

test("GitHub writes only a success and skips an existing success for that commit", async () => {
  const writes: { path: string; body: Record<string, string> }[] = [];
  let statuses: Record<string, string>[] = [];
  const request = async (path: string, body?: Record<string, string>) => {
    if (body) {
      writes.push({ path, body });
      statuses = [body];
    }
    return { statuses };
  };
  assert.equal(await postSuccess(request, sha), true);
  assert.equal(await postSuccess(request, sha), false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, `/repos/IIRoan/solace/statuses/${sha}`);
  assert.equal(writes[0].body.context, "zeabur/production");
  assert.equal(writes[0].body.state, "success");
});

test("one watch checks completion across reconnects and ignores later downtime", async () => {
  const requests: URLSearchParams[] = [];
  const seen: string[] = [];
  const abort = new AbortController();
  const event = (type: string, object: object) => `${JSON.stringify({ type, object })}\n`;
  const frames = [
    event("ADDED", workload({ readyReplicas: 1 })),
    [event("ADDED", workload()), event("MODIFIED", workload({ readyReplicas: 0 })),
      event("MODIFIED", workload()), event("DELETED", {})].join(""),
  ];
  const request = async (path: string) => {
    requests.push(new URL(path, "https://example.test").searchParams);
    const body = frames.shift();
    if (!body) abort.abort();
    const response = Readable.from(body ? [body.slice(0, 8), body.slice(8)] : []);
    return Object.assign(response, { statusCode: 200 });
  };
  await watchFrontend(request, async ({ revision }) => {
    seen.push(revision);
    return true;
  }, abort.signal);
  assert.deepEqual(seen, [sha]);
  assert.equal(requests.length, 3);
  for (const parameters of requests) {
    assert.equal(parameters.get("fieldSelector"), "metadata.name=solace-web");
    assert.equal(parameters.get("watch"), "true");
    assert.equal(parameters.get("sendInitialEvents"), "true");
  }
});
