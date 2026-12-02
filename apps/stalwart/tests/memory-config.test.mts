/** Verify allocator settings under the container's unprivileged service user. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

const IMAGE = process.env.STALWART_TEST_IMAGE;

describe("MemoryConfigTests", { skip: IMAGE ? false : "Set STALWART_TEST_IMAGE to the built mail image" }, () => {
  it("allocator releases pages and caps arenas", () => {
    const script =
      'options="$(readlink /etc/malloc.conf || true)"; ln -sfn "${options:+$options,}stats_print:true" /etc/malloc.conf; runuser -u stalwart -- /usr/local/bin/stalwart --version';
    const result = spawnSync(
      "podman",
      ["run", "--rm", "--network", "none", "--user", "root", "--entrypoint", "/bin/sh", IMAGE ?? "", "-ec", script],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(result.status, 0);
    assert.ok(result.stderr.includes("opt.background_thread: true (background_thread: true)"));
    assert.ok(result.stderr.includes("opt.narenas: 8\n"));
  });
});
