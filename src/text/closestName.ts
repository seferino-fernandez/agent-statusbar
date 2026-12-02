/**
 * Closest-name typo suggestions via Levenshtein edit distance.
 *
 * Lives in `src/text/` as a leaf so both configuration validation (`src/config/`) and template
 * parsing (`src/widgets/templateFields.ts`) share one distance ceiling without upward imports.
 */

function levenshtein(left: string, right: string): number {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    let diagonal = row[0] ?? 0;
    row[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const above = row[rightIndex] ?? 0;
      row[rightIndex] = Math.min(
        above + 1,
        (row[rightIndex - 1] ?? 0) + 1,
        diagonal + Number(left[leftIndex - 1] !== right[rightIndex - 1]),
      );
      diagonal = above;
    }
  }
  return row[right.length] ?? 0;
}

/**
 * The closest known name to `query`, or `null` when nothing is within edit distance 3.
 */
export function closestName(query: string, candidates: ReadonlyArray<string>): string | null {
  const normalized = query.toLowerCase();
  let result: string | null = null;
  let distance = 4;
  for (const candidate of candidates) {
    const candidateDistance = levenshtein(normalized, candidate);
    if (candidateDistance < distance) {
      distance = candidateDistance;
      result = candidate;
    }
  }
  return result;
}
