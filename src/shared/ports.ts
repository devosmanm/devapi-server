// Which destination ports outbound requests may use.
//
// An explicit ALLOW list, not a block list: only these ports are usable unless the operator
// names others in EXECUTION_ALLOWED_PORTS. Ordinary web APIs use 80 and 443; 8080 and 8443 are
// the usual alternatives. Everything else is refused by default, so a request cannot be aimed at
// an arbitrary service on a public host.
export const DEFAULT_ALLOWED_PORTS: readonly number[] = [80, 443, 8080, 8443];

// Ports of services that must never be reached through an HTTP tool: remote login, mail,
// name and file services, databases, remote desktop, caches. These stay refused even when an
// operator lists them in the allow list, so a mistake in configuration cannot open them.
export const ALWAYS_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  21, 22, 23, 25, 53, 69, 110, 111, 119, 123, 135, 137, 138, 139, 143, 161, 389, 445, 465, 514, 587,
  636, 873, 993, 995, 1433, 1521, 2049, 2375, 2376, 3306, 3389, 5432, 5900, 6379, 9200, 11211,
  27017,
]);

export type PortListResult = { ok: true; ports: number[] } | { ok: false; problems: string[] };

/** Parses "80,443,8080" into a validated list. Problem texts never repeat the input. */
export function parsePortList(text: string): PortListResult {
  const entries = text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  const problems: string[] = [];
  const ports: number[] = [];

  if (entries.length === 0) problems.push('EXECUTION_ALLOWED_PORTS must list at least one port.');
  if (entries.length > 50) problems.push('EXECUTION_ALLOWED_PORTS may list at most 50 ports.');

  for (const entry of entries) {
    const port = Number(entry);
    if (!/^\d+$/.test(entry) || !Number.isInteger(port) || port < 1 || port > 65535) {
      problems.push('EXECUTION_ALLOWED_PORTS must contain only whole numbers from 1 to 65535.');
    } else if (ALWAYS_BLOCKED_PORTS.has(port)) {
      problems.push(`EXECUTION_ALLOWED_PORTS may not include port ${port}: it is always blocked.`);
    } else if (!ports.includes(port)) {
      ports.push(port);
    }
  }

  return problems.length > 0
    ? { ok: false, problems: [...new Set(problems)] }
    : { ok: true, ports };
}
