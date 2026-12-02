import { z } from "./zod";

const base64Schema = z.base64();
const saltSchema = z.string().refine((salt) => {
  if (salt.length < 11 || salt.length > 512) return false;
  const padded = salt.padEnd(Math.ceil(salt.length / 4) * 4, "=");
  return (
    base64Schema.safeParse(padded).success &&
    Math.floor((salt.replace(/=+$/, "").length * 3) / 4) >= 8
  );
});

// Retain low-cost legacy readers while bounding work to the API's supported maximum.
export const mailVaultKdfParamsSchema = z
  .strictObject({
    saltB64: saltSchema,
    memoryKiB: z.number().int().min(8).max(131_072),
    iterations: z.number().int().min(1).max(4),
    parallelism: z.number().int().min(1).max(4),
  })
  .refine((params) => params.memoryKiB >= 8 * params.parallelism);
