import type { ConfigDiagnostic } from "../config/types";

/**
 * One configuration finding as `config validate` lists it and `doctor` quotes it, so the two
 * cannot drift: `[code] path: message`.
 *
 * @remarks
 * Both print under a line that names the document they validated, `documentSource`. A finding
 * raised in another file the configuration reads, such as a custom preset, has a path into that
 * file, so its line names the file between the code and the path. The rule keys on the finding's
 * own `source` alone, never on what kind of file it is, so a file that starts producing findings
 * later is covered without a change here.
 */
export function formatConfigFinding(finding: ConfigDiagnostic, documentSource: string): string {
  const file = finding.source === documentSource ? "" : `${finding.source} `;
  return `[${finding.code}] ${file}${finding.path}: ${finding.message}`;
}
