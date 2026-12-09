# Safecloud — THREATS

Each row covers one way someone might try to reach a document that is not theirs, what stops it, and which test proves it.
Tests are in `server/tests/`. Run them with `npm test` inside `server`.

| # | Attack | Defence | Proof |
|---|--------|---------|-------|
| 1 | Guess or change a document id in the URL (G1) | Every document route calls the access service, which reads the document and its shares from the database on each request. Invalid, missing, deleted and unshared ids all get the same 404. | documentsViewDownload.test.js: identical 404 for invalid id, not found, not shared and deleted |
| 2 | Call the API directly without a session | `requireAuth` runs before every document handler and returns 401. | documents.test.js and documentsViewDownload.test.js: logged-out requests refused |
| 3 | Use a link that worked before revoke (G2) | Permissions are never cached in a session or token. Revoke removes the share, and the next request reads the database. | documentsViewDownload.test.js: revokes immediately when share is removed; documentsShareRevokeDelete.test.js: downgrade and revoke enforced immediately |
| 4 | View-only user calls download (G3) | The access service returns 403 for download on a view share. The UI also hides the button, but the server decides. | documentsViewDownload.test.js: view vs download permissions |
| 5 | Non-owner shares, revokes or deletes (G4) | Management routes allow only the owner or an admin. Everyone else gets the same 404 as for a missing document. | documentsShareRevokeDelete.test.js: uniform 404 for non-owners and recipients |
| 6 | Admin reads someone else's file | Admins can manage sharing and deletion, but the file routes have no admin bypass. | documentsViewDownload.test.js: denies admin file access |
| 7 | Admin shares someone else's document with themselves | Sharing with yourself is refused, including for admins. | documentsShareRevokeDelete.test.js: self-sharing and admin self-share refused |
| 8 | Sign up as admin | Signup ignores any role sent by the client and sets `user`. Admins are created only by a server script that reads the password from an environment variable. | auth.test.js: role ignored; auditViewer.test.js: createAdmin script |
| 9 | Cross-site request forging | The session cookie is httpOnly and sameSite=lax, and state-changing requests need a matching CSRF token. | auth.test.js: rejects state-changing requests missing or with invalid CSRF token; documents.test.js: enforces CSRF protection on multipart uploads; documentsShareRevokeDelete.test.js: refuses logged-out and missing/invalid CSRF requests on share, revoke, and delete |
| 10 | Password guessing | bcrypt hashing, a 72-byte limit, and a login rate limit. | auth.test.js: rate limit and 72-byte limit |
| 11 | Session fixation | The session is regenerated on login and destroyed on logout. | auth.test.js: regenerates session on login, destroys on logout |
| 12 | Malicious or disguised upload | The server checks file content (magic bytes, strict UTF-8 text), the extension, the size (5 MB) and a single file per upload. Files are served with nosniff, a restrictive CSP and a safe Content-Disposition. | documents.test.js: spoofed types, empty and oversized files; documentsViewDownload.test.js: security headers; documents.test.js: restricts extra multipart fields and multiple files |
| 13 | Skip auditing with HEAD or Range requests | HEAD is refused with 405. Range is ignored and the full file is served with one audit entry. | documentsViewDownload.test.js: HEAD and Range |
| 14 | An action succeeds but its audit write fails (G5) | Upload, share, revoke and delete write the change and the audit entry in one transaction. View and download write the entry before sending any bytes. | documents.test.js: cleans up Document and GridFS file when audit write fails; documentsShareRevokeDelete.test.js: rolls back share, revoke, and delete when audit write fails; documentsViewDownload.test.js: sends zero bytes if audit write fails on view or download; auth.test.js: fails signup and login with no logged-in session if audit write fails |
| 15 | Edit or delete audit entries through the app (G5) | No audit mutation routes exist (404 or 405). Model hooks block updates, deletes and bulk writes. | auditViewer.test.js: 404 or 405 on mutation; audit.test.js: blocks mutations |
| 16 | Edit the audit log directly in the database | Each entry includes the previous entry's hash, and a chain head records the latest one. Verification detects an edited entry or deleted newest entries. | auditViewer.test.js: tampered entry and deleted newest entry detected |
| 17 | See another user's audit entries | The audit list is filtered on the server to documents the user owns. Recipients and other users see nothing, and nobody sees other users' logins. | auditViewer.test.js: owner, recipient and admin visibility |
| 18 | Race conditions on the audit chain or share changes | Audit writes use transactions and a chain head. Share updates are atomic. | audit.test.js: simultaneous writes; documentsShareRevokeDelete.test.js: simultaneous share and revoke |

## Known limits

- Revoke blocks future requests. It cannot recall a copy already downloaded, a screenshot, or a file already open in someone's browser.
- View-only cannot stop saving or screenshots of what the browser displays.
- Hash chaining detects tampering but does not prevent it. Someone with full database access could rewrite both the entries and the chain head. Recording the head hash somewhere outside the database reduces this.
- Only successful logins are audited. Failed access attempts are not logged.
- Sharing by email lets an owner learn whether an address is registered.
- Content checks confirm file signatures, not that a file is harmless.