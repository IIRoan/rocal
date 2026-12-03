// Mail's OpenPGP.js entry: the Hermes shim both apps share, plus a filter for OpenPGP's development debug output.
import { silenceOpenPgpDebugLogs } from "./openpgp-debug-filter";

if (__DEV__) silenceOpenPgpDebugLogs();

export * from "@workspace/native-core/lib/openpgp-hermes";
