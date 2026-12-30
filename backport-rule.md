Vigil keeps a release branch that takes copies of fixes after they merge on the
default branch. Most fixes wait for the next minor release. A fix goes to the
release branch only when it does one of these:

- closes a security hole rated high or critical, or one that can be used without
  signing in;
- stops Vigil taking a response action on the wrong target, or without the
  approval it needs, whatever its rating;
- fixes an install, upgrade or start that fails, or a console or service that
  goes down in ordinary use;
- stops stored data being lost, corrupted or wrongly deleted;
- fixes a shipped integration or feature that does not work at all;
- stops detections being silently missed, or a real alert being closed as false.

These wait for the next minor release, even with no workaround: any other
security fix rated medium or low, slowness, rare timing problems, wrong labels or
run statuses, results wrong only in a narrow case, CI changes, new features and
cleanup.

A fix that needs a database change is never copied, and neither is a fix for code
the release branch does not have. A security fix that changes what an operator
must set or do to upgrade waits for the next minor release, unless the hole is
rated high or critical. If in doubt, leave it off. The reason names which line
above the fix meets.
