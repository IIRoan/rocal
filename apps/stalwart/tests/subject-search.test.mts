/** Unit and integration tests for the disposable Stalwart subject-search probe harness. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterEach, describe, it } from "node:test";

import { asArray, asRecord, asString, parseJsonUnknown, podman, probeDeps, withTarget } from "./probe-subject-search.mts";

const defaultDeps = { ...probeDeps };

afterEach(() => {
  Object.assign(probeDeps, defaultDeps);
});

const SUBJECT_IMAGE = process.env.STALWART_SUBJECT_TEST_IMAGE;

describe(
  "SubjectProbeCleanupIntegrationTests",
  { skip: SUBJECT_IMAGE ? false : "Set STALWART_SUBJECT_TEST_IMAGE to the built test mail image" },
  () => {
    it("owned anonymous volumes are removed", async () => {
      const volumes = new Set<string>();
      try {
        await withTarget(SUBJECT_IMAGE ?? "", async ({ database, server }) => {
          for (const container of [database, server]) {
            const inspected = asArray(parseJsonUnknown(podman("inspect", container)), "inspect");
            const mounts = asArray(asRecord(inspected[0], "inspect[0]").Mounts, "Mounts");
            for (const rawMount of mounts) {
              const mount = asRecord(rawMount, "mount");
              if (mount.Type === "volume" && typeof mount.Name === "string") {
                volumes.add(mount.Name);
              }
            }
          }
        });
        assert.ok(volumes.size > 0, "The image fixtures must exercise anonymous volumes");
        for (const volume of volumes) {
          const result = spawnSync("podman", ["volume", "exists", volume], { timeout: 30_000 });
          assert.equal(result.status, 1, "The probe retained an anonymous volume");
        }
      } finally {
        for (const volume of volumes) {
          spawnSync("podman", ["volume", "rm", volume], { timeout: 30_000 });
        }
      }
    });
  },
);

describe("SubjectProbeTargetTests", () => {
  it("command timeout does not expose arguments", () => {
    probeDeps.runSync = () => ({ status: null, stdout: "", timedOut: true });
    let caught: unknown = null;
    try {
      podman("run", "-e", "PASSWORD=must-stay-private");
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error);
    assert.match(caught.message, /run command timed out/);
    assert.ok(!caught.message.includes("must-stay-private"));
  });

  it("transient network cleanup is retried", async () => {
    const removals: string[][] = [];
    probeDeps.sleep = async () => {};
    probeDeps.podman = (...args) => {
      if (args[0] === "network" && args[1] === "rm") {
        removals.push(args);
        if (removals.length === 1) throw new Error("Synthetic network teardown is still busy");
      }
      if (args[0] === "inspect") {
        return JSON.stringify([{ NetworkSettings: { Ports: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "12345" }] } } }]);
      }
      return "";
    };
    await withTarget("localhost/test-subject-image", async () => {});
    assert.equal(removals.length, 2);
  });

  it("permanent container cleanup failure still removes the other resources", async () => {
    const calls: string[][] = [];
    probeDeps.sleep = async () => {};
    probeDeps.podman = (...args) => {
      calls.push(args);
      if (args[0] === "inspect") {
        return JSON.stringify([{ NetworkSettings: { Ports: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "12345" }] } } }]);
      }
      if (args[0] === "rm" && args[args.length - 1].endsWith("-mail")) {
        throw new Error("Synthetic removal failure");
      }
      return "";
    };
    await assert.rejects(
      () => withTarget("localhost/test-subject-image", async () => {}),
      /cleanup failed.*container/,
    );
    assert.equal(calls.filter((args) => args[0] === "rm" && args[args.length - 1].endsWith("-mail")).length, 3);
    assert.ok(calls.some((args) => args[0] === "rm" && args[args.length - 1].endsWith("-pg")));
    assert.deepEqual(calls[calls.length - 1].slice(0, 2), ["network", "rm"]);
  });

  it("mail waits for postgres TCP instead of its temporary unix server", async () => {
    let tcpChecks = 0;
    let tcpReady = false;
    probeDeps.sleep = async () => {};
    probeDeps.podman = (...args) => {
      if (args[0] === "exec" && args[2] === "pg_isready") {
        if (args.includes("-h")) {
          tcpChecks++;
          if (tcpChecks < 2) throw new Error("Postgres TCP is starting");
          tcpReady = true;
        }
        return "";
      }
      if (args[0] === "run" && args[args.length - 1] === "localhost/test-subject-image") {
        assert.ok(tcpReady, "Unix readiness must not start the mail server");
      }
      if (args[0] === "inspect") {
        return JSON.stringify([{ NetworkSettings: { Ports: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "12345" }] } } }]);
      }
      return "";
    };
    await withTarget("localhost/test-subject-image", async () => {
      assert.ok(tcpReady);
    });
    assert.equal(tcpChecks, 2);
  });

  it("partial server creation is cleaned up", async () => {
    const calls: string[][] = [];
    probeDeps.podman = (...args) => {
      calls.push(args);
      if (args[0] === "run" && args[args.length - 1] === "localhost/test-subject-image") {
        throw new Error("Synthetic server creation failed");
      }
      return "";
    };
    await assert.rejects(
      () =>
        withTarget("localhost/test-subject-image", async () => {
          assert.fail("A failed container must never be used");
        }),
      /Synthetic server creation failed/,
    );
    const names = calls.filter((args) => args[0] === "run").map((args) => args[args.indexOf("--name") + 1]);
    const removed = calls.filter((args) => args[0] === "rm").map((args) => args[args.length - 1]);
    assert.deepEqual(removed, [...names].reverse());
    assert.deepEqual(calls[calls.length - 1].slice(0, 2), ["network", "rm"]);
  });

  it("non-loopback binding is refused and cleaned up", async () => {
    const calls: string[][] = [];
    probeDeps.podman = (...args) => {
      calls.push(args);
      if (args[0] === "inspect") {
        return JSON.stringify([{ NetworkSettings: { Ports: { "8080/tcp": [{ HostIp: "0.0.0.0", HostPort: "12345" }] } } }]);
      }
      return "";
    };
    await assert.rejects(
      () =>
        withTarget("localhost/solace-test-stalwart", async () => {
          assert.fail("An externally bound target must never be used");
        }),
      /exclusive loopback binding/,
    );
    assert.equal(calls.filter((args) => args[0] === "rm").length, 2);
    assert.ok(!calls.some((args) => args[args.length - 1] === "/tmp/solace-test-ready"));
  });

  it("setup finishes before the target can be used", async () => {
    const events: string[] = [];
    probeDeps.podman = (...args) => {
      if (args[0] === "inspect") {
        return JSON.stringify([{ NetworkSettings: { Ports: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "12345" }] } } }]);
      }
      if (args[args.length - 1] === "/tmp/solace-test-ready") {
        events.push("ready");
      }
      return "";
    };
    await withTarget("localhost/solace-test-stalwart", async ({ base }) => {
      assert.equal(asString(base, "base"), "http://127.0.0.1:12345");
      events.push("used");
    });
    assert.deepEqual(events, ["ready", "used"]);
  });
});
