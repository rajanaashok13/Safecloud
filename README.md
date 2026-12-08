# TrustVault

MERN project skeleton (`client/` with React + Vite, `server/` with Express + Mongoose).

## Prerequisites (Windows)

- [Node.js](https://nodejs.org/) (v20+ recommended) and npm
- A MongoDB Atlas connection string (or local MongoDB instance)

## Setup on Windows (PowerShell)

1. **Install dependencies** for both `server/` and `client/` from the repository root:

   ```powershell
   npm run install
   ```

2. **Configure environment variables** by copying the example file:

   ```powershell
   Copy-Item server\.env.example server\.env
   ```

   Edit `server\.env` and replace the placeholder `MONGO_URI` and `SESSION_SECRET` values.
   In production (`NODE_ENV=production`), the server will refuse to start if `MONGO_URI` or `SESSION_SECRET` is missing.

3. **Run in development** (open two PowerShell terminals from `d:\TrustVault`):

   Terminal 1 (Express API on port `5000`):

   ```powershell
   npm --prefix server run dev
   ```

   Terminal 2 (Vite dev server with `/api` proxy to `http://localhost:5000`):

   ```powershell
   npm --prefix client run dev
   ```

4. **Verify health endpoint**:

   Open `http://localhost:5173/api/health` (via Vite proxy) or `http://localhost:5000/api/health` directly.
   It returns JSON showing whether the database is connected.

## Root Scripts

- `npm run install` — Installs npm dependencies in `server/` and `client/`
- `npm run build` — Builds the React client (`client/dist/`)
- `npm start` — Starts the Express server (`server/src/index.js`)
