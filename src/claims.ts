// The claim one runner holds on an issue while it builds it.
//
// The in-progress label says that an issue is claimed, and cannot say by whom:
// adding a label that is already on succeeds, so two runners that add it in the
// same minute both believe they hold it, and any runner that takes it off frees
// the issue under a build still running. On Dec 30 both happened, and five
// issues in a day were built twice.
//
// So a claim is a comment too. GitHub numbers comments in the order they were
// posted, so runners that claim at once read the same list and agree on the
// earliest, and only the runner that posted one takes it down. The label is
// what people and the backlog filters read; the comment is what decides.

const CLAIM_RE = /^<!-- factory-claim -->/;

export interface ClaimComment {
  id: number;
  login: string;
  body: string;
  createdAt: string;
}

export function claimBody(operator: string | null): string {
  return `<!-- factory-claim -->\n🏭 ${operator ? `${operator}'s runner` : 'A factory runner'} is working on this. This comment is its claim, and goes when the work ends.`;
}

/**
 * The claim that holds an issue: the earliest one a trusted author posted
 * within `maxAgeMs`. Past that its runner died holding it, the age at which
 * the label is released too. Null when nothing holds the issue.
 */
export function holdingClaim(comments: ClaimComment[], trusted: Set<string>, maxAgeMs: number, now = Date.now()): ClaimComment | null {
  return comments
    .filter((c) => CLAIM_RE.test(c.body) && trusted.has(c.login) && now - Date.parse(c.createdAt) < maxAgeMs)
    .sort((a, b) => a.id - b.id)[0] ?? null;
}
