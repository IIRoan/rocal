/** Validate the rendered Solace resources and export the deployed gateway test fixture. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = ".zeabur";
const NAMESPACE = "solace-gitops";
const PINNED_IMAGE_RE = /^[^@\s]+@sha256:[0-9a-f]{64}$/;

type YamlRecord = Record<string, unknown>;

function asRecord(value: unknown, context: string): YamlRecord {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), context);
  return value as YamlRecord;
}

function asArray(value: unknown, context: string): unknown[] {
  assert.ok(Array.isArray(value), context);
  return value;
}

function asString(value: unknown, context: string): string {
  assert.equal(typeof value, "string", context);
  return value as string;
}

function parseYamlDocs(text: string): YamlRecord[] {
  const parsed: unknown = Bun.YAML.parse(text);
  const rawDocs = Array.isArray(parsed) ? parsed : parsed === null || parsed === undefined ? [] : [parsed];
  return rawDocs.filter((doc): doc is YamlRecord => Boolean(doc && typeof doc === "object" && !Array.isArray(doc)));
}

function readDocs(path: string): YamlRecord[] {
  return parseYamlDocs(readFileSync(path, "utf8"));
}

function render(flux: string, spec: YamlRecord, path: string): YamlRecord[] {
  const metadata = asRecord(spec.metadata, "kustomization metadata");
  const name = asString(metadata.name, "kustomization name");
  const dir = mkdtempSync(join(tmpdir(), "solace-zeabur-"));
  const specFile = join(dir, "kustomization.yaml");
  try {
    writeFileSync(specFile, Bun.YAML.stringify(spec), "utf8");
    const output = execFileSync(
      flux,
      [
        "build",
        "kustomization",
        name,
        "--namespace",
        NAMESPACE,
        "--dry-run",
        "--strict-substitute",
        "--path",
        path,
        "--kustomization-file",
        specFile,
      ],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    return parseYamlDocs(output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function identity(doc: YamlRecord): [string, string | undefined, string] {
  const metadata = asRecord(doc.metadata, "doc.metadata");
  const ns = metadata.namespace;
  return [
    asString(doc.kind, "doc.kind"),
    typeof ns === "string" ? ns : undefined,
    asString(metadata.name, "doc.metadata.name"),
  ];
}

function identityKey(id: [string, string | undefined, string]): string {
  return JSON.stringify(id);
}

function findResource(docs: YamlRecord[], kind: string, namespace: string | undefined, name: string): YamlRecord {
  const found = docs.find((doc) => {
    const [k, ns, n] = identity(doc);
    return k === kind && ns === namespace && n === name;
  });
  assert.ok(found, `Missing resource ${kind}/${namespace ?? ""}/${name}`);
  return found;
}

function walkYamlFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkYamlFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".yaml")) {
      results.push(full);
    }
  }
  return results;
}

function checkApplicationScope(): void {
  const clusterKinds = new Set([
    "Node",
    "ClusterRole",
    "ClusterRoleBinding",
    "StorageClass",
    "HelmChart",
    "HelmChartConfig",
    "IngressClass",
    "ClusterIssuer",
    "ValidatingAdmissionPolicy",
    "ValidatingAdmissionPolicyBinding",
  ]);
  const allowedNamespaces = new Set<string | undefined>([undefined, "solace-mail", "solace-gitops"]);
  const reporterPath = resolve(ROOT, "prerequisites/production-status/reporter.yaml");
  for (const filePath of walkYamlFiles(ROOT)) {
    for (const doc of readDocs(filePath)) {
      const kind = typeof doc.kind === "string" ? doc.kind : undefined;
      assert.ok(!kind || !clusterKinds.has(kind), filePath);
      const metadata = (doc.metadata && typeof doc.metadata === "object" && !Array.isArray(doc.metadata)
        ? doc.metadata
        : {}) as YamlRecord;
      const namespace = typeof metadata.namespace === "string" ? metadata.namespace : undefined;
      const reporterUsesBuilderSecret =
        resolve(filePath) === reporterPath &&
        namespace === "builder-system" &&
        metadata.name === "solace-production-status" &&
        (kind === "ServiceAccount" || kind === "Deployment" || kind === "NetworkPolicy");
      assert.ok(allowedNamespaces.has(namespace) || reporterUsesBuilderSecret, filePath);
      if (kind === "Namespace") {
        assert.equal(metadata.name, "solace-mail", filePath);
      }
      if (kind === "NetworkPolicy") {
        const spec = asRecord(doc.spec, filePath);
        const selector = asRecord(spec.podSelector, filePath);
        const matchLabels = selector.matchLabels;
        const hasMatchLabels = Boolean(
          matchLabels && typeof matchLabels === "object" && Object.keys(matchLabels as YamlRecord).length > 0,
        );
        const expressions = Array.isArray(selector.matchExpressions) ? selector.matchExpressions : [];
        const hasMatchExpr = expressions.some((rule) => {
          const op = asRecord(rule, filePath).operator;
          return op === "In" || op === "Exists";
        });
        assert.ok(hasMatchLabels || hasMatchExpr, filePath);
      }
      const spec = doc.spec as YamlRecord | undefined;
      const template = spec?.template as YamlRecord | undefined;
      const pod = (template?.spec as YamlRecord | undefined) ?? {};
      const containers = [
        ...(Array.isArray(pod.containers) ? pod.containers : []),
        ...(Array.isArray(pod.initContainers) ? pod.initContainers : []),
      ];
      for (const container of containers) {
        const image = typeof (container as YamlRecord).image === "string" ? ((container as YamlRecord).image as string) : "";
        const beforeAt = image.split("@", 1)[0];
        const lastSlash = beforeAt.split("/").pop() ?? "";
        const repository = lastSlash.split(":", 1)[0];
        assert.ok(
          repository !== "traefik" && repository !== "cloudflared" && repository !== "zeabur-builder",
          filePath,
        );
      }
    }
  }
}

function checkGateway(
  deployment: YamlRecord,
  configs: Map<string, YamlRecord>,
  volume: string,
): Record<string, string> {
  const metadata = asRecord(deployment.metadata, "deployment.metadata");
  const spec = asRecord(deployment.spec, "deployment.spec");
  const template = asRecord(asRecord(spec.template, "deployment.spec.template").spec, "deployment.spec.template.spec");
  const volumes = asArray(template.volumes, "template.volumes");
  const mount = volumes.find((v) => asRecord(v, "volume").name === volume);
  assert.ok(mount, `Missing volume ${volume}`);
  const configName = asString(asRecord(asRecord(mount, "volume").configMap, "volume.configMap").name, "configMap.name");
  const configKey = JSON.stringify([asString(metadata.namespace, "deployment.namespace"), configName]);
  const config = configs.get(configKey);
  assert.ok(config, `Missing ConfigMap ${configName}`);
  assert.equal(config.immutable, true, configName);
  const data = asRecord(config.data, `${configName}.data`);
  assert.ok("haproxy.cfg" in data, configName);
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(data)) {
    result[k] = asString(v, `${configName}.data.${k}`);
  }
  return result;
}

function checkStalwartSecurity(deployment: YamlRecord): void {
  const [, namespace, name] = identity(deployment);
  assert.equal(namespace, "solace-mail", name);
  const template = asRecord(
    asRecord(asRecord(deployment.spec, "deployment.spec").template, "deployment.spec.template").spec,
    "deployment.spec.template.spec",
  );
  const podSecurity = asRecord(template.securityContext, `${name} securityContext`);
  for (const rawContainer of asArray(template.containers, `${name} containers`)) {
    const container = asRecord(rawContainer, `${name} container`);
    const label = `${name}/${asString(container.name, "container.name")}`;
    const security = asRecord(container.securityContext, label);
    const effective = { ...podSecurity, ...security };
    assert.equal(effective.runAsNonRoot, true, label);
    assert.ok(typeof effective.runAsUser === "number" && effective.runAsUser > 10000, label);
    assert.ok(typeof effective.runAsGroup === "number" && effective.runAsGroup > 10000, label);
    assert.equal(asRecord(effective.seccompProfile, label).type, "RuntimeDefault", label);
    assert.equal(security.allowPrivilegeEscalation, false, label);
    assert.equal(security.readOnlyRootFilesystem, true, label);
    const dropped = asArray(asRecord(security.capabilities, label).drop, label);
    assert.ok(dropped.includes("ALL"), label);
    const resources = asRecord(container.resources, label);
    for (const budget of ["requests", "limits"] as const) {
      const budgetObj = asRecord(resources[budget], `${label}.${budget}`);
      assert.ok("cpu" in budgetObj && "memory" in budgetObj, label);
    }
  }
}

function checkServiceTargets(network: YamlRecord[], workload: YamlRecord, serviceNames: readonly string[]): void {
  const pod = asRecord(asRecord(workload.spec, "workload.spec").template, "workload.spec.template");
  const podSpec = asRecord(pod.spec, "pod.spec");
  const podLabels = asRecord(asRecord(pod.metadata, "pod.metadata").labels, "pod.metadata.labels");
  const initContainers = Array.isArray(podSpec.initContainers)
    ? podSpec.initContainers.filter((c) => asRecord(c, "initContainer").restartPolicy === "Always")
    : [];
  const containers = [...asArray(podSpec.containers, "pod.spec.containers"), ...initContainers];
  const declared = new Set<unknown>();
  for (const rawContainer of containers) {
    const container = asRecord(rawContainer, "container");
    const ports = Array.isArray(container.ports) ? container.ports : [];
    for (const rawPort of ports) {
      const port = asRecord(rawPort, "port");
      declared.add(port.containerPort);
      declared.add(port.name);
    }
  }
  for (const name of serviceNames) {
    const service = findResource(network, "Service", "solace-mail", name);
    const serviceSpec = asRecord(service.spec, name);
    const selector = asRecord(serviceSpec.selector, name);
    for (const [k, v] of Object.entries(selector)) {
      assert.deepEqual(podLabels[k], v, name);
    }
    for (const rawPort of asArray(serviceSpec.ports, name)) {
      const port = asRecord(rawPort, name);
      assert.ok(declared.has(port.targetPort), `${name}: targetPort ${String(port.targetPort)} not declared`);
    }
  }
}

function checkFrontend(network: YamlRecord[], workloads: YamlRecord[]): void {
  const web = findResource(workloads, "StatefulSet", "solace-mail", "solace-web");
  checkServiceTargets(network, web, ["solace-web"]);
  const webSpec = asRecord(web.spec, "solace-web.spec");
  const service = findResource(network, "Service", "solace-mail", asString(webSpec.serviceName, "serviceName"));
  const serviceSpec = asRecord(service.spec, "solace-web service.spec");
  assert.equal(serviceSpec.clusterIP, "None");
  assert.equal(serviceSpec.publishNotReadyAddresses, true);
  const pod = asRecord(asRecord(webSpec.template, "solace-web.template").spec, "solace-web.template.spec");
  const containers = asArray(pod.containers, "solace-web containers");
  assert.equal(containers.length, 1);
  const frontend = asRecord(containers[0], "frontend container");
  assert.equal(pod.automountServiceAccountToken, false);
  assert.ok(!("initContainers" in pod));
  assert.equal(frontend.name, "frontend");
  assert.match(asString(frontend.image, "frontend.image"), PINNED_IMAGE_RE);
}

function checkIngressRoutes(network: YamlRecord[], workloads: YamlRecord[]): void {
  const namespace = "solace-mail";
  const publicIngress = findResource(network, "Ingress", namespace, "solace-public");
  const expectedPaths: Record<string, Array<[string, string]>> = {
    "api.solace.onl": [["/", "Prefix"]],
    "autodiscover.solace.onl": [
      ["/autodiscover/autodiscover.xml", "Exact"],
      ["/autodiscover/autodiscover.json", "Prefix"],
    ],
    "autoconfig.solace.onl": [
      ["/mail/config-v1.1.xml", "Exact"],
      ["/.well-known/autoconfig/mail/config-v1.1.xml", "Exact"],
      ["/.well-known/mail-v1.xml", "Exact"],
    ],
    "ua-auto-config.solace.onl": [
      ["/.well-known/user-agent-configuration.json", "Exact"],
      ["/.well-known/mail-v1.xml", "Exact"],
    ],
    "mta-sts.solace.onl": [["/.well-known/mta-sts.txt", "Exact"]],
    "mail.solace.onl": [["/", "Prefix"]],
  };
  const publicSpec = asRecord(publicIngress.spec, "solace-public.spec");
  const rules = asArray(publicSpec.rules, "solace-public.spec.rules").map((r) => asRecord(r, "ingress rule"));
  assert.equal(rules.length, Object.keys(expectedPaths).length);
  const actualPaths: Record<string, Array<[string, string]>> = {};
  for (const rule of rules) {
    const host = asString(rule.host, "rule.host");
    const http = asRecord(rule.http, host);
    const paths = asArray(http.paths, host).map((p) => asRecord(p, host));
    actualPaths[host] = paths.map((p) => [asString(p.path, host), asString(p.pathType, host)]);
    const service = host === "api.solace.onl" ? "solace-api-direct" : "mail-public-direct";
    for (const p of paths) {
      assert.deepEqual(p.backend, { service: { name: service, port: { number: 8085 } } });
    }
  }
  assert.deepEqual(actualPaths, expectedPaths);
  const certificate = findResource(workloads, "Certificate", namespace, "solace-public");
  const certSpec = asRecord(certificate.spec, "certificate.spec");
  assert.deepEqual(publicSpec.tls, [
    {
      hosts: certSpec.dnsNames,
      secretName: certSpec.secretName,
    },
  ]);
  assert.deepEqual(
    certSpec.dnsNames,
    rules.map((rule) => rule.host),
  );
}

function validateRedis(docs: YamlRecord[], network: YamlRecord[]): void {
  const names = [
    "mail-redis",
    "mail-redis-replica",
    "mail-redis-sentinel-a",
    "mail-redis-sentinel-b",
    "mail-redis-sentinel-witness",
  ] as const;
  const ips: Record<string, string> = {};
  for (const name of names) {
    const service = findResource(network, "Service", "solace-mail", name);
    ips[name] = asString(asRecord(service.spec, name).clusterIP, `${name}.clusterIP`);
  }
  assert.equal(new Set(Object.values(ips)).size, names.length);
  for (const name of names) {
    const workload = findResource(docs, "StatefulSet", "solace-mail", name);
    const containers = asArray(
      asRecord(asRecord(asRecord(workload.spec, name).template, name).spec, name).containers,
      name,
    );
    const commandList = asArray(asRecord(containers[0], name).command, name);
    const command = asString(commandList[commandList.length - 1], name);
    assert.ok(command.includes(ips[name]), name);
    if (name.includes("sentinel")) {
      assert.ok(command.includes(`sentinel monitor solace ${ips["mail-redis"]} 6379`), name);
    } else {
      for (const sentinel of names) {
        if (sentinel.includes("sentinel")) {
          assert.ok(command.includes(ips[sentinel]), name);
        }
      }
    }
  }
}

export function check(flux: string, gatewayDir?: string): void {
  checkApplicationScope();
  const stages: Record<string, string> = {
    solace: ".",
    "solace-stalwart-a": "solace-mail/stalwart-a",
    "solace-stalwart-b": "solace-mail/stalwart-b",
  };
  const specs: Record<string, YamlRecord> = {};
  for (const [name, stagePath] of Object.entries(stages)) {
    specs[name] = {
      apiVersion: "kustomize.toolkit.fluxcd.io/v1",
      kind: "Kustomization",
      metadata: { name, namespace: NAMESPACE },
      spec: {
        path: join(ROOT, stagePath),
        postBuild: { substituteStrategy: "Always" },
        sourceRef: { kind: "GitRepository", name: "solace" },
      },
    };
  }
  const common = specs.solace;
  const commonSpec = asRecord(common.spec, "common.spec");
  const network = render(flux, common, join(ROOT, "prerequisites/networking"));
  const prerequisites = readDocs(join(ROOT, "prerequisites/project.yaml"));
  assert.deepEqual(new Set(prerequisites.map((doc) => doc.kind)), new Set(["Namespace"]));
  const seen = new Set<string>([...network, ...prerequisites].map((doc) => identityKey(identity(doc))));
  const fixtures: Array<Record<string, string>> = [];
  const images: string[] = [];
  const drainCommands: unknown[] = [];

  for (const name of Object.keys(stages)) {
    const obj = specs[name];
    const spec = asRecord(obj.spec, `${name}.spec`);
    assert.deepEqual(spec.sourceRef, commonSpec.sourceRef);
    const docs = render(flux, obj, asString(spec.path, `${name}.spec.path`));
    for (const doc of docs) {
      const id = identity(doc);
      const key = identityKey(id);
      assert.ok(!seen.has(key), `Duplicate resource ${key}`);
      assert.equal(id[1], "solace-mail", key);
      seen.add(key);
    }
    const configs = new Map<string, YamlRecord>();
    const deployments = new Map<string, YamlRecord>();
    for (const doc of docs) {
      const meta = asRecord(doc.metadata, "doc.metadata");
      if (doc.kind === "ConfigMap") {
        configs.set(JSON.stringify([meta.namespace, meta.name]), doc);
      } else if (doc.kind === "Deployment") {
        deployments.set(asString(meta.name, "deployment.name"), doc);
      }
    }
    const releaseContainers: Record<string, string> = {
      "stalwart-a": "stalwart",
      "stalwart-b": "stalwart",
      "solace-api": "api",
      notifications: "worker",
    };
    for (const [deploymentName, containerName] of Object.entries(releaseContainers)) {
      const dep = deployments.get(deploymentName);
      if (dep) {
        const containers = asArray(
          asRecord(asRecord(asRecord(dep.spec, deploymentName).template, deploymentName).spec, deploymentName)
            .containers,
          deploymentName,
        );
        const target = containers.find((c) => asRecord(c, deploymentName).name === containerName);
        assert.ok(target, `Missing container ${containerName} in ${deploymentName}`);
        const image = asString(asRecord(target, deploymentName).image, deploymentName);
        assert.match(image, PINNED_IMAGE_RE, image);
      }
    }
    if (name !== "solace") {
      const replica = name.replace(/^solace-/, "");
      assert.deepEqual(new Set(deployments.keys()), new Set([replica]));
      const deployment = deployments.get(replica);
      assert.ok(deployment);
      fixtures.push(checkGateway(deployment, configs, "config"));
      const depSpec = asRecord(deployment.spec, replica);
      assert.ok(typeof depSpec.minReadySeconds === "number" && depSpec.minReadySeconds >= 60, replica);
      assert.deepEqual(depSpec.strategy, { type: "Recreate" }, replica);
      checkStalwartSecurity(deployment);
      checkServiceTargets(network, deployment, ["mail-live", "mail-inbound", "mail-public-direct"]);
      const containers = asArray(
        asRecord(asRecord(depSpec.template, replica).spec, replica).containers,
        replica,
      ).map((c) => asRecord(c, replica));
      const gateway = containers.find((c) => c.name === "gateway");
      const stalwart = containers.find((c) => c.name === "stalwart");
      assert.ok(gateway && stalwart, replica);
      const gatewayProbe = asRecord(gateway.readinessProbe, `${replica}/gateway readinessProbe`);
      const stalwartProbe = asRecord(stalwart.readinessProbe, `${replica}/stalwart readinessProbe`);
      assert.deepEqual(gatewayProbe.httpGet, { path: "/readyz", port: 8084, scheme: "HTTP" });
      assert.equal(gatewayProbe.failureThreshold, 1);
      const gatewayLifecycle = asRecord(gateway.lifecycle, `${replica}/gateway lifecycle`);
      assert.deepEqual(gatewayLifecycle.preStop, { sleep: { seconds: 20 } });
      const stalwartLifecycle = asRecord(stalwart.lifecycle, `${replica}/stalwart lifecycle`);
      const stalwartPreStop = asRecord(stalwartLifecycle.preStop, `${replica}/stalwart preStop`);
      drainCommands.push(asRecord(stalwartPreStop.exec, `${replica}/stalwart preStop.exec`).command);
      const mounts = asArray(stalwart.volumeMounts, `${replica}/stalwart volumeMounts`);
      assert.ok(
        mounts.some((m) => {
          const mount = asRecord(m, "mount");
          return mount.name === "gateway-tmp" && mount.mountPath === "/run/solace-gateway";
        }),
      );
      assert.equal(gatewayProbe.initialDelaySeconds, 8);
      assert.equal(stalwartProbe.initialDelaySeconds, 8);
      images.push(asString(gateway.image, `${replica}/gateway image`));
    } else {
      assert.ok(!deployments.has("stalwart-a") && !deployments.has("stalwart-b"));
      const apiDeployment = deployments.get("solace-api");
      const notificationsDeployment = deployments.get("notifications");
      assert.ok(apiDeployment && notificationsDeployment);
      checkGateway(apiDeployment, configs, "edge");
      checkServiceTargets(network, apiDeployment, ["solace-api", "solace-api-direct"]);
      checkFrontend(network, docs);
      checkGateway(notificationsDeployment, configs, "mail-gate");
      validateRedis(docs, network);
      checkIngressRoutes(network, docs);
    }
    console.log(`${name}: rendered ${docs.length} resources`);
  }

  assert.deepEqual(fixtures[0], fixtures[1]);
  assert.deepEqual(drainCommands[0], drainCommands[1]);
  assert.equal(images.length, 2);
  for (const image of images) {
    assert.match(image, PINNED_IMAGE_RE, image);
  }
  const alias = findResource(network, "Service", "solace-mail", "mail-pg");
  assert.deepEqual(asRecord(alias.spec, "mail-pg.spec").selector, {
    "cnpg.io/cluster": "mail-database",
    "cnpg.io/instanceRole": "primary",
  });
  console.log(`Networking: rendered ${network.length} resources, including the mail database alias`);
  if (gatewayDir) {
    mkdirSync(gatewayDir, { recursive: true });
    for (const key of ["haproxy.cfg", "admin-gate.lua"] as const) {
      writeFileSync(join(gatewayDir, key), fixtures[0][key], "utf8");
    }
    const uniqueImages = [...new Set(images)];
    writeFileSync(join(gatewayDir, "images"), `${uniqueImages.join("\n")}\n`, "utf8");
    writeFileSync(join(gatewayDir, "drain-command.json"), `${JSON.stringify(drainCommands[0])}\n`, "utf8");
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      flux: { type: "string", default: "flux" },
      "gateway-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log("Usage: bun run scripts/check-zeabur.ts [--flux flux] [--gateway-dir DIR]");
    process.exit(0);
  }
  check(values.flux ?? "flux", values["gateway-dir"]);
}
