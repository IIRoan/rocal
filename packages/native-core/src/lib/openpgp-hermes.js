// Install native crypto before OpenPGP evaluates its browser build.
import "./install-native-crypto";
import * as openpgp from "openpgp/dist/openpgp.min.mjs";
import { applyHermesPacketListPatch } from "./openpgp-hermes-patch";

applyHermesPacketListPatch(openpgp.PacketList);

export * from "openpgp/dist/openpgp.min.mjs";
