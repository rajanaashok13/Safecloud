
# Safecloud — PROMPTS

A log of where the AI helped, where it was wrong, and what I did about it.

## 8 Dec 2026 - Audit chain could not detect deleted entries (audit trail)
**Asked:** Authentication plus an append-only audit service with hash chaining.
**Tool produced:** A plan using an in-process queue to serialise writes, and a verify function that only checked the links between entries.
**What was wrong:** Removing the newest entries would leave a valid chain, so deletion would go unnoticed. The in-process queue also would not protect against simultaneous writes from more than one server instance.
**What I did instead:** Required a chain-head document updated in the same MongoDB transaction as each entry, and a verification step that compares the newest entry with the head.
**Commit:** https://github.com/rajanaashok13/safecloud/commit/10aeccc

## 9 Dec 2026 - Upload plan promised to reject HTML in .txt files
**Asked:** Upload with content checking.
**Tool produced:** A plan saying HTML renamed to .txt would be refused.
**What was wrong:** Its own rule (valid UTF-8 text) would accept it, so the planned test could not pass.
**What I did instead:** Changed the rule to accept it only as text/plain, served with nosniff and a restrictive CSP, and corrected the test.
**Commit:** https://github.com/rajanaashok13/safecloud/commit/0244024

## 9 Dec 2026 - Duplicate share entries could grant the wrong level (access control)
**Asked:** A second session reviewed the view/download code against my rules.
**Tool produced:** A rule-by-rule check where every rule passed.
**What was wrong:** The access check used the first matching share, so a user with two entries for one document could get the wrong permission level.
**What I did instead:** Required one share entry per user per document, updates on re-share, and use of the highest level if duplicates ever exist.
**Commit:** https://github.com/rajanaashok13/safecloud/commit/17fc7f5 (the fix). The code it reviewed was committed in https://github.com/rajanaashok13/safecloud/commit/ee143ba

## 9 Dec 2026 - Passing tests hid an error-handler bug (audit trail)
**Asked:** Audit viewer, chain verification and an admin script.
**Tool produced:** 45 passing tests.
**What was wrong:** The test output showed ERR_HTTP_HEADERS_SENT from the global error handler, which tried to send a JSON error after a file stream had already started.
**What I did instead:** Had the handler check whether headers were already sent, and added a test for failures in the middle of a response.
**Commit:** https://github.com/rajanaashok13/safecloud/commit/7aaca18

## 8 Dec 2026 - Assumed the database cluster was deleted
**Asked:** Why the backend could not connect to MongoDB.
**Tool produced:** A conclusion that the cluster hostname probably no longer existed.
**What was wrong:** Atlas showed the cluster was only paused for inactivity.
**What I did instead:** Resumed it from the Atlas dashboard.
**Commit:** none (no code change)
## 9 Dec 2026 - Shipped MongoDB driver had critical advisories
**Asked:** Authentication, upload, sharing and the audit log, built by the agent.
**Tool produced:** A working app using a mongoose version whose MongoDB driver had two critical advisories.
**What was wrong:** `npm audit --omit=dev` reported them, and the only suggested fix was a major-version upgrade that could break things.
**What I did instead:** Tried the upgrade on a separate branch. The first test run failed only because NODE_ENV=production made npm skip the test tools. After reinstalling with dev dependencies, all 51 tests passed and the audit showed 0 vulnerabilities, so I merged it.
**Commit:** https://github.com/rajanaashok13/Safecloud/commit/1184116