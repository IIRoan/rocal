import { join } from "node:path";
import { createNativeMetroConfig } from "../../packages/native-core/metro-config.mts";

export default createNativeMetroConfig(
  import.meta.dirname,
  join(import.meta.dirname, "src/lib/mail/openpgp-hermes.ts"),
);
