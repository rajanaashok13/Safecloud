# Safecloud

A secure document-sharing app. People upload confidential files, share them with specific users as **view** or **download**, and revoke access at any time. Every check happens on the server, and every security-relevant action is written to a tamper-evident audit log.

**Live app:** https://safecloud-dcso.onrender.com
**Threat model:** [THREATS.md](THREATS.md) | **AI log:** [PROMPTS.md](PROMPTS.md)

## Features

- Signup, login and logout with server-side sessions and bcrypt password hashing
- Upload PDF, PNG, JPG and TXT files (5 MB limit). Files are private until shared
- Share a document with another user by email at **view** or **download** level
- Revoke access: the next request from that user is refused, including through old links
- Owner or admin can delete (soft delete) a document
- "Owned by me" and "Shared with me" lists
- Audit trail for signup, login, logout, upload, view, download, share, revoke, delete and admin creation
- Admins can read the whole audit log and verify its hash chain. Owners see the log for their own documents

## Stack

React (Vite), Node.js, Express, MongoDB with Mongoose, GridFS for file storage, express-session with connect-mongo.

## Project structure

```text
client/    React app
server/
  src/
    models/       User, Document, AuditLog, AuditHead
    routes/       auth, documents, audit
    middleware/   requireAuth, csrf, rateLimit
    services/     accessService, auditService, gridfsService
    utils/        fileValidation
  scripts/        createAdmin.js
  tests/          automated tests
PROBLEM.md  THREATS.md  PROMPTS.md
```

## Run locally

Requirements: Node.js, and a MongoDB database (for example a free MongoDB Atlas cluster).

```bash
cd server
npm install
cd ../client
npm install
```

Create `server/.env` from `server/.env.example` and fill in your own values:

| Variable | Purpose |
|----------|---------|
| `PORT` | Server port (default 5000) |
| `NODE_ENV` | `development` or `production` |
| `MONGO_URI` | MongoDB connection string, with `/trustvault` as the database name |
| `SESSION_SECRET` | Long random string used to sign session cookies |
| `MONGO_URI_TEST` | Optional, for tests only |

Never commit `server/.env`.

Start the two apps in separate terminals:

```bash
cd server
npm run dev
```

```bash
cd client
npm run dev
```

Open http://localhost:5173. The Vite dev server forwards `/api` requests to the backend.

## Tests

```bash
cd server
npm test
```

The tests run on a temporary, isolated MongoDB replica set and never touch your real database. They cover login and sessions, upload, view and download access rules, share, revoke and delete, the audit viewer, and tamper detection. Some tests print "Simulated ... failure" lines on purpose, to prove that failures leave nothing half-done.

## Create an admin

Signup can never create an admin. Create one from the server folder with a script. The password is read from an environment variable, never from the command line.

PowerShell:

```powershell
cd server
$env:ADMIN_PASSWORD = "choose-a-strong-password"
node scripts/createAdmin.js admin@example.com
Remove-Item Env:ADMIN_PASSWORD
```

The script uses the database in `server/.env` and writes an audit entry.

## How access control works

- One access service decides every document request. It reads the document and its shares from the database each time, so nothing is cached and revoke applies immediately.
- A missing, deleted, invalid or unshared document returns the same 404, so a user cannot tell which ids exist.
- A view-only user calling download gets 403. Logged-out requests get 401.
- Only the owner or an admin can share, revoke or delete. Admins can manage sharing but cannot read file contents.
- Files are served only through authenticated routes, with `no-store`, `nosniff` and a restrictive content security policy.
- State-changing requests need a CSRF token. Cookies are httpOnly and sameSite=lax. Login is rate limited and the session is regenerated on login.

## How the audit trail works

- Each entry stores the actor, action, document, time and the hash of the previous entry (SHA-256). A single chain-head record tracks the newest entry.
- Upload, share, revoke and delete write their audit entry in the same database transaction as the change. View and download write the entry before any file bytes are sent. If the audit write fails, the action fails.
- There are no routes to edit or delete entries, and the model blocks updates, deletes and bulk writes.
- `GET /api/audit/verify` (admin only) recomputes the chain and compares it with the head, so an edited entry or removed newest entries are detected.

## API summary

| Route | Purpose |
|-------|---------|
| `POST /api/auth/signup`, `login`, `logout`; `GET /api/auth/me`, `csrf` | Accounts and sessions |
| `GET /api/documents`, `POST /api/documents` | Lists and upload |
| `GET /api/documents/:id/view`, `/download` | Audited file access |
| `POST /api/documents/:id/shares` | Share (owner or admin) |
| `DELETE /api/documents/:id/shares/:userId` | Revoke (owner or admin) |
| `DELETE /api/documents/:id` | Delete (owner or admin) |
| `GET /api/audit`, `GET /api/audit/verify` | Audit log and chain check |

## Known limits

- Revoke cannot recall a copy already downloaded, and view-only cannot stop screenshots.
- Hash chaining detects tampering but does not prevent someone with full database access from rewriting everything. Recording the head hash outside the database would reduce this.
- Only successful logins are audited. Failed access attempts are not logged.

More detail is in [THREATS.md](THREATS.md).