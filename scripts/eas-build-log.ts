/** Strip signing identities, device UDIDs and certificate serials/fingerprints from public EAS build logs. */
const REDACTIONS: [RegExp, string][] = [
  [/[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}/g, "[redacted udid]"],
  [/[0-9A-Fa-f]{40}/g, "[redacted udid]"],
  // Without the s flag `.` stops at a carriage return and leaves the rest of the line readable.
  [/(common name = ).*/s, "$1[redacted]"],
  [/^(\s*Apple Team( ID)?\s*[:=]?\s*).*/s, "$1[redacted]"],
  [/(Apple Team( ID)?\s*[:=]?\s*)[^\s)]+/g, "$1[redacted]"],
  [/^(\s*(Serial Number|Developer Portal ID)\s+).*/s, "$1[redacted]"],
  [/^(\s*-\s+).*\(UDID:.*/s, "$1[redacted device]"],
  [/^(\s*Provisioned devices\s+).*/s, "$1[redacted]"],
];

const redact = (line: string) => REDACTIONS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), line);

let rest = "";
for await (const chunk of process.stdin.setEncoding("utf8")) {
  const lines = `${rest}${chunk}`.split("\n");
  rest = lines.pop() ?? "";
  for (const line of lines) console.log(redact(line));
}
if (rest) console.log(redact(rest));
