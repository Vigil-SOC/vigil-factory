Vigil keeps a release branch that takes copies of fixes after they merge on the
default branch. A fix goes there when it fixes a security problem, a crash, lost
or corrupted data, or something serious with no workaround, and it needs no
database change. New features, cleanup, and anything with a migration wait for
the next minor release. A bug in code the release branch does not have is never
a backport.

A security fix that changes what an operator must set or do to upgrade waits for
the next minor release, unless the hole is rated high or critical.
