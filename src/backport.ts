// The one line an agent answers the backport question with, for every agent
// that is asked it: the groomer about a bug, the security fixer about its PR.
// One pattern for both, so a line one parser reads the other reads too.
//
// The line may start the way an agent dresses its closing lines — indented,
// bulleted, quoted, bold — since a yes the factory fails to read drops the
// label without a word.

export const BACKPORT_RE = /^[\s>*-]*BACKPORT:\**[ \t]*yes\b\**[ \t]*(?:[—–:,-]+[ \t]*)?(.*?)\**[ \t]*$/gim;
// Only a yes is read, but a "BACKPORT: no" the agent writes anyway is still
// machinery, not reasoning for a comment.
export const BACKPORT_LINE_RE = /^[\s>*-]*BACKPORT:.*$/gim;

/** The reason on the reply's last `BACKPORT: yes` line, or undefined when it has none. */
export function backportReason(text: string): string | undefined {
  const line = [...text.matchAll(BACKPORT_RE)].at(-1);
  return line ? line[1]!.trim().replace(/\.$/, '') : undefined;
}
