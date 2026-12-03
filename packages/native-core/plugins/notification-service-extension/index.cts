/** Adds the iOS Notification Service Extension; the App Group id doubles as its keychain access group. */
const fs = require("node:fs") as typeof import("node:fs");
const path = require("node:path") as typeof import("node:path");
const settings =
  require("../../expo-apps.json") as typeof import("../../expo-apps.json");
const cryptoPolicy =
  require("../../../calendar-core/src/crypto-policy.json") as typeof import("../../../calendar-core/src/crypto-policy.json");
const { withDangerousMod, withEntitlementsPlist, withXcodeProject } =
  require("expo/config-plugins") as typeof import("expo/config-plugins");

type ExpoConfig = import("expo/config").ExpoConfig;
type ExtensionProps = {
  appGroup: string;
  keychainService: string;
  deploymentTarget: string;
};

const TARGET_NAME = settings.notificationExtensionTargetName;
const SWIFT_FILE = "NotificationService.swift";
const INFO_PLIST_FILE = `${TARGET_NAME}-Info.plist`;
const ENTITLEMENTS_FILE = `${TARGET_NAME}.entitlements`;
const PRIVACY_FILE = "PrivacyInfo.xcprivacy";
const APP_GROUPS_ENTITLEMENT = "com.apple.security.application-groups";

function extensionBundleIdentifier(appBundleIdentifier: string) {
  return `${appBundleIdentifier}.${settings.notificationExtensionBundleSuffix}`;
}

function escapeXml(value: string) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function infoPlist({
  version,
  buildNumber,
  appGroup,
  keychainService,
}: Record<"version" | "buildNumber" | "appGroup" | "keychainService", string>) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>$(DEVELOPMENT_LANGUAGE)</string>
  <key>CFBundleDisplayName</key>
  <string>${TARGET_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>$(EXECUTABLE_NAME)</string>
  <key>CFBundleIdentifier</key>
  <string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>$(PRODUCT_NAME)</string>
  <key>CFBundlePackageType</key>
  <string>$(PRODUCT_BUNDLE_PACKAGE_TYPE)</string>
  <key>CFBundleShortVersionString</key>
  <string>${escapeXml(version)}</string>
  <key>CFBundleVersion</key>
  <string>${escapeXml(buildNumber)}</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.usernotifications.service</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).NotificationService</string>
  </dict>
  <key>SolaceAppGroup</key>
  <string>${escapeXml(appGroup)}</string>
  <key>SolaceKeychainService</key>
  <string>${escapeXml(keychainService)}</string>
</dict>
</plist>
`;
}

function entitlementsPlist(appGroup: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>${APP_GROUPS_ENTITLEMENT}</key>
  <array>
    <string>${escapeXml(appGroup)}</string>
  </array>
</dict>
</plist>
`;
}

function withAppGroupEntitlement(
  config: ExpoConfig,
  { appGroup }: ExtensionProps,
) {
  return withEntitlementsPlist(config, (mod) => {
    const groups = new Set(
      mod.modResults[APP_GROUPS_ENTITLEMENT] as string[] | undefined,
    );
    groups.add(appGroup);
    mod.modResults[APP_GROUPS_ENTITLEMENT] = [...groups];
    return mod;
  });
}

function withExtensionFiles(config: ExpoConfig, props: ExtensionProps) {
  return withDangerousMod(config, [
    "ios",
    async (mod) => {
      const targetDir = path.join(
        mod.modRequest.platformProjectRoot,
        TARGET_NAME,
      );
      await fs.promises.mkdir(targetDir, { recursive: true });
      const swift = await fs.promises.readFile(
        require.resolve(`./${SWIFT_FILE}`),
        "utf8",
      );
      const { aesGcm, notification } = cryptoPolicy;
      const policy = `\nprivate enum SolaceCryptoPolicy {\n  static let keyBytes = ${aesGcm.keyBits / 8}\n  static let ivBytes = ${aesGcm.ivBytes}\n  static let tagBytes = ${aesGcm.tagBits / 8}\n  static let notificationVersion = ${JSON.stringify(notification.wireVersion)}\n}\n`;
      await fs.promises.writeFile(
        path.join(targetDir, SWIFT_FILE),
        swift + policy,
      );
      await fs.promises.copyFile(
        require.resolve(`./${PRIVACY_FILE}`),
        path.join(targetDir, PRIVACY_FILE),
      );
      await fs.promises.writeFile(
        path.join(targetDir, INFO_PLIST_FILE),
        infoPlist({
          version: mod.version ?? settings.version,
          buildNumber:
            mod.ios?.buildNumber ?? String(settings.initialBuildNumber),
          appGroup: props.appGroup,
          keychainService: props.keychainService,
        }),
      );
      await fs.promises.writeFile(
        path.join(targetDir, ENTITLEMENTS_FILE),
        entitlementsPlist(props.appGroup),
      );
      return mod;
    },
  ]);
}

function withExtensionTarget(config: ExpoConfig, props: ExtensionProps) {
  return withXcodeProject(config, (mod) => {
    const project = mod.modResults;
    const bundleIdentifier = mod.ios?.bundleIdentifier;
    if (!bundleIdentifier) {
      throw new Error(
        "notification-service-extension: ios.bundleIdentifier is required",
      );
    }

    // `xcode` assumes these sections exist when adding target dependencies.
    const objects = project.hash.project.objects;
    objects.PBXTargetDependency = objects.PBXTargetDependency ?? {};
    objects.PBXContainerItemProxy = objects.PBXContainerItemProxy ?? {};

    let targetId =
      project.findTargetKey(TARGET_NAME) ||
      project.findTargetKey(`"${TARGET_NAME}"`);
    const mainGroupId = project.getFirstProject().firstProject.mainGroup;
    if (!targetId) {
      const group = project.addPbxGroup(
        [SWIFT_FILE, INFO_PLIST_FILE, ENTITLEMENTS_FILE],
        TARGET_NAME,
        TARGET_NAME,
      );
      project.addToPbxGroup(group.uuid, mainGroupId);

      const target = project.addTarget(
        TARGET_NAME,
        "app_extension",
        TARGET_NAME,
        extensionBundleIdentifier(bundleIdentifier),
      );
      project.addBuildPhase(
        [SWIFT_FILE],
        "PBXSourcesBuildPhase",
        "Sources",
        target.uuid,
      );
      project.addBuildPhase(
        [],
        "PBXResourcesBuildPhase",
        "Resources",
        target.uuid,
      );
      project.addBuildPhase(
        [],
        "PBXFrameworksBuildPhase",
        "Frameworks",
        target.uuid,
      );
      targetId = target.uuid;
      if (mod.ios?.appleTeamId) {
        project.addTargetAttribute(
          "DevelopmentTeam",
          mod.ios.appleTeamId,
          target,
        );
      }
    }
    const privacyFile = project.addFile(
      `${TARGET_NAME}/${PRIVACY_FILE}`,
      mainGroupId,
      { lastKnownFileType: "text.xml" },
    );
    if (privacyFile) {
      privacyFile.uuid = project.generateUuid();
      privacyFile.target = targetId;
      project.addToPbxBuildFileSection(privacyFile);
      project.addToPbxResourcesBuildPhase(privacyFile);
    }

    const configurations = project.pbxXCBuildConfigurationSection();
    for (const key of Object.keys(configurations)) {
      const buildSettings = configurations[key]?.buildSettings;
      if (!buildSettings || buildSettings.PRODUCT_NAME !== `"${TARGET_NAME}"`) {
        continue;
      }
      buildSettings.CODE_SIGN_ENTITLEMENTS = `${TARGET_NAME}/${ENTITLEMENTS_FILE}`;
      buildSettings.CODE_SIGN_STYLE = "Automatic";
      buildSettings.INFOPLIST_FILE = `${TARGET_NAME}/${INFO_PLIST_FILE}`;
      buildSettings.IPHONEOS_DEPLOYMENT_TARGET = props.deploymentTarget;
      buildSettings.MARKETING_VERSION = mod.version ?? settings.version;
      buildSettings.CURRENT_PROJECT_VERSION =
        mod.ios?.buildNumber ?? String(settings.initialBuildNumber);
      buildSettings.SWIFT_VERSION = "5.0";
      buildSettings.TARGETED_DEVICE_FAMILY = mod.ios?.supportsTablet
        ? `"1,2"`
        : `"1"`;
      buildSettings.GENERATE_INFOPLIST_FILE = "NO";
      if (mod.ios?.appleTeamId) {
        buildSettings.DEVELOPMENT_TEAM = mod.ios.appleTeamId;
      }
    }
    return mod;
  });
}

function withNotificationServiceExtension(
  config: ExpoConfig,
  props: ExtensionProps,
) {
  if (!props?.appGroup || !props?.keychainService || !props?.deploymentTarget) {
    throw new Error(
      "notification-service-extension: appGroup, keychainService, and deploymentTarget are required",
    );
  }
  config = withAppGroupEntitlement(config, props);
  config = withExtensionFiles(config, props);
  config = withExtensionTarget(config, props);
  return config;
}

module.exports = withNotificationServiceExtension;
module.exports.TARGET_NAME = TARGET_NAME;
module.exports.extensionBundleIdentifier = extensionBundleIdentifier;
