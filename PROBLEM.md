# The problem
TrustVault — a secure document-sharing system where the wrong person genuinely cannot reach a file, you can prove exactly who did, and when you revoke access it stops working immediately.

## The scenario
People upload confidential documents and share them with specific colleagues — some may only view, some may download. Access is granted and later revoked. Your job is the part that is easy to get wrong and hard to fake: enforcing who can touch what on the server, and keeping an audit trail you cannot quietly edit.

## What the app must do
- Accounts — sign up and log in. Sessions and passwords handled server-side.
- Upload — an owner uploads a document (a file). It is private by default — reachable by no one but the owner until it is shared.
- Share — the owner grants another user access to a specific document at a permission level: view or download.
- Access — a user can open or download a document only at the level shared with them, and only while it is shared. Every check is on the server.
- Revoke — the owner removes a user's access. From that moment the user can no longer view or download it — including through any link or id that worked before.
- Audit trail — every security-relevant action (upload, share, revoke, view, download, login) is recorded with who, what, which document, and when.
- View the trail — an owner or admin can read the audit log for their documents. It is append-only: it cannot be edited or deleted through the app.
- My documents — pages listing what you own and what has been shared with you.

## The guarantees we actually test (this is the challenge)
Build the above so that all of these hold. These are the hard gate.

- G1 — No unauthorised access, ever. A user cannot reach a document that is not shared with them — not by guessing or changing a document id or URL, not by calling the API directly, not by any client-side trick. Authorisation is checked on the server for every access. Hiding a button is not access control. We test every system the same way: we sign in as an ordinary user and try to reach documents we were never given.
- G2 — Revoke means revoked, immediately. Once the owner revokes a user's access, every path to that document is refused for that user straight away — a direct download link, a share token, or an id that worked a minute ago.
- G3 — Permission levels are enforced. A user granted view cannot download; only an owner can change sharing. Enforced server-side, not hidden in the UI.
- G4 — Owners only. Only a document's owner (or an admin) can share, revoke or delete it. Naming someone else's document id must be refused on the server.
- G5 — The audit trail is complete and tamper-evident. Every action above writes exactly one entry — actor, action, document, timestamp — and entries cannot be altered or removed through the app. No gaps, no edits.

## Deliverables
- A deployed, working app (a public link we can open).
- A GitHub repository — keep it private until the deadline, then make it public; put the link on the form.
- A THREATS.md: the ways in you thought about, and how your app stops each one — with the tests that prove it.
- A PROMPTS.md written as you go: where the AI was wrong and what you did about it. It carries real marks.
- The submission form on the site, filled in.

## How we mark (out of 100)
- Security — what a tester can actually reach on your deployed system (G1, G2, G4): 35
- Threat thinking — your THREATS.md, and whether your tests actually test it: 15
- Functionality — the flows above working end to end: 15
- AI-PROMPTS — an honest, specific PROMPTS.md: 15
- Engineering — structure, tests, migrations, config: 10
- Documentation, deployment & demo: 10

Pass mark: 70. Hard gate — fail any one and the submission fails regardless of total: G1 server-side authorisation · G2 immediate revocation · G4 owner-only control · G5 tamper-evident audit trail.

## Grounds for rejection
- Sharing your code, repo or account with another candidate. If two submissions are substantially the same, both are rejected.
- Making the repository public before the deadline.
- Submitting work that is not yours (a tutorial, a found repo, anyone else's).
- Faking commit history or claiming features that do not work.
- Pointing anything malicious at our systems or another candidate's