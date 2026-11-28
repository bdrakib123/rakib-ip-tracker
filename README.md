# RAKIB IP Intelligence System

Version **3.0.0** is the unified, privacy-conscious IP intelligence dashboard. The repository root contains the single application, started by `src/server.js` and deployed as a Render Web Service through the Render Dashboard.

## Runtime and storage

- Node.js `>=20.18.1`; Express 5 and UAParser.js.
- Render is the only supported deployment target. Configure a Web Service manually in the Render Dashboard.
- Storage supports versioned JSON, MongoDB, or Neon PostgreSQL. JSON requires a persistent Render disk and a single process. MongoDB uses `STORAGE_BACKEND=mongodb` plus `MONGODB_URI` (and optional `MONGODB_DB_NAME`); it creates collections and indexes automatically at startup and requires no migration command. Neon uses `STORAGE_BACKEND=neon-postgres` plus `DATABASE_URL` and requires its one-time schema migration. There is no fallback between backends. JSON storage requires a persistent Render disk, an exclusive single-process lock, atomic writes, and a 64 MiB file limit. Neon requires explicit `STORAGE_BACKEND=neon-postgres` and `DATABASE_URL`; there is no fallback between backends.
- Stored IP values are encrypted with AES-256-GCM, with keyed hashes for repeat-visitor checks and admin search.
- The public visitor dashboard is usable without an account or login. It displays only the current visitor’s own connection details; public history masks IPs. Detailed records and destructive admin controls remain protected by server-side administrator authentication.
- Only Neon schema migrations are manual (`npm run migrate:neon`). MongoDB collections and indexes are initialized automatically. Switching to MongoDB starts a fresh history; old JSON/Neon records are not imported.

Changing the existing JSON-backed service to Neon is not a data migration. The legacy JSON dataset has not been imported or reconciled; preserve the existing storage and encryption key until an approved migration and recovery procedure is completed. Production remains **NO-GO** until owner-side data, proxy, backup, and Render configuration checks pass.

## Local setup

1. Copy `.env.example` to a private `.env` and set unique local values. `ADMIN_PASSWORD` must be at least 16 characters; `IP_ENCRYPTION_KEY` must be exactly 64 hexadecimal characters.
2. Install and run:

   ```sh
   npm ci
   npm start
   ```

3. Open `http://localhost:3000`; the public dashboard requires no user login. `/healthz` is the health endpoint and `/admin` is the protected administrator console.

Run checks from the repository root:

```sh
npm run check
npm test
npm ls --omit=dev --depth=0
npm audit --omit=dev
```

`npm run test:browser` runs the Playwright suite when Firefox is installed in a supported Linux environment. Unit tests use synthetic data and do not require production services.

## Render Dashboard deployment

See [Render Web Service deployment](docs/DEPLOYMENT_GUIDE.md) for the manual setup, storage-specific environment variables, health check, and rollback guidance. Render supplies `PORT`; the server binds to `0.0.0.0`. A JSON-backed production service needs a persistent disk and one process. Neon-backed operation requires an initialized compatible schema. MongoDB-backed operation requires only a valid connection URL and automatically initializes its collections/indexes; it does not import old JSON/Neon history. No Render service or production database connection has been verified here.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [API contracts](docs/API_DOCUMENTATION.md)
- [Security and privacy](docs/SECURITY_AND_PRIVACY.md)
- [Render deployment](docs/DEPLOYMENT_GUIDE.md)
- [Deployment readiness checklist](docs/DEPLOYMENT_READINESS_CHECKLIST.md)
- [Test report](docs/TEST_REPORT.md)
- [Changelog](CHANGELOG.md)
