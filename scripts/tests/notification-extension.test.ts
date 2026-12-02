import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const xcode = require("xcode") as {
  project: (path: string) => Record<string, unknown>;
};
const plugin = require("../../packages/native-core/plugins/notification-service-extension/index.cts") as {
  (config: Record<string, unknown>, props: Record<string, unknown>): {
    version: string;
    ios: { bundleIdentifier: string; buildNumber: string; supportsTablet?: boolean };
    mods: {
      ios: {
        dangerous: (mod: Record<string, unknown>) => Promise<unknown>;
        xcodeproj: (mod: Record<string, unknown>) => Promise<unknown>;
      };
    };
  };
  TARGET_NAME: string;
};

describe("iOS Notification Service Extension config plugin", () => {
  it("adds and updates the extension target, privacy manifest, and plist idempotently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "solace-extension-test-"));
    try {
      const project = xcode.project(join(directory, "project.pbxproj")) as {
        hash: Record<string, unknown>;
        addTarget: (name: string, type: string, subfolder: string, bundleId: string) => unknown;
        findTargetKey: (name: string) => string;
        pbxResourcesBuildPhaseObj: (targetId: string) => { files: unknown[] };
        pbxXCBuildConfigurationSection: () => Record<string, { buildSettings?: Record<string, string> }>;
        pbxNativeTargetSection: () => Record<string, { name?: string }>;
      };
      project.hash = {
        project: {
          objects: {
            PBXProject: {
              PROJECT: { isa: "PBXProject", mainGroup: "MAIN", targets: [], attributes: {} },
              PROJECT_comment: "Project object",
            },
            PBXGroup: { MAIN: { isa: "PBXGroup", children: [], sourceTree: '"<group>"' } },
            PBXNativeTarget: {},
            PBXFileReference: {},
            PBXBuildFile: {},
            XCBuildConfiguration: {},
            XCConfigurationList: {},
          },
        },
      };
      project.addTarget("Calendar", "application", "Calendar", "onl.example.calendar");
      const config = plugin(
        {
          name: "Calendar",
          slug: "calendar",
          version: "1.0.1",
          ios: { bundleIdentifier: "onl.example.calendar", buildNumber: "27" },
        },
        {
          appGroup: "group.onl.example.calendar",
          keychainService: "onl.example.keys",
          deploymentTarget: "16.4",
        },
      );
      const request = { platformProjectRoot: directory };
      await config.mods.ios.dangerous({ ...config, modRequest: request });
      await config.mods.ios.xcodeproj({ ...config, modResults: project, modRequest: request });

      const targetId = project.findTargetKey(`"${plugin.TARGET_NAME}"`);
      const resources = project.pbxResourcesBuildPhaseObj(targetId);
      expect(resources.files.length).toBe(1);
      const manifest = await readFile(join(directory, plugin.TARGET_NAME, "PrivacyInfo.xcprivacy"), "utf8");
      expect(manifest).toMatch(/NSPrivacyTracking<\/key>\s*<false\/>/);
      const extensionConfigurations = () =>
        Object.values(project.pbxXCBuildConfigurationSection()).filter(
          (value) => value.buildSettings?.PRODUCT_NAME === `"${plugin.TARGET_NAME}"`,
        );
      for (const { buildSettings } of extensionConfigurations()) {
        expect(buildSettings?.TARGETED_DEVICE_FAMILY).toBe('"1"');
      }

      config.version = "1.0.2";
      config.ios.buildNumber = "28";
      config.ios.supportsTablet = true;
      await config.mods.ios.dangerous({ ...config, modRequest: request });
      await config.mods.ios.xcodeproj({ ...config, modResults: project, modRequest: request });
      expect(resources.files.length).toBe(1);

      const configurations = extensionConfigurations();
      expect(configurations.length).toBe(2);
      for (const { buildSettings } of configurations) {
        expect(buildSettings?.MARKETING_VERSION).toBe("1.0.2");
        expect(buildSettings?.CURRENT_PROJECT_VERSION).toBe("28");
        expect(buildSettings?.TARGETED_DEVICE_FAMILY).toBe('"1,2"');
      }
      const info = await readFile(join(directory, plugin.TARGET_NAME, `${plugin.TARGET_NAME}-Info.plist`), "utf8");
      expect(info).toMatch(/CFBundleVersion<\/key>\s*<string>28<\/string>/);
      expect(Object.values(project.pbxNativeTargetSection()).filter((value) => value.name).length).toBe(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
