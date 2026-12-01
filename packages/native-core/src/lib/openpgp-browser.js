import * as openpgp from "openpgp/dist/openpgp.min.mjs";
import { applyHermesPacketListPatch } from "./openpgp-hermes-patch";

// TODO(crypto-maintainers): remove when OpenPGP's AES-GCM handles React Native's missing userAgent.
if (typeof globalThis.navigator.userAgent !== "string") {
  Object.defineProperty(globalThis.navigator, "userAgent", {
    value: "ReactNative",
    configurable: true,
  });
}

applyHermesPacketListPatch(openpgp.PacketList);

export * from "openpgp/dist/openpgp.min.mjs";
