# Local Development & Deployment

## Local Development

1. Install dependencies (Node.js 22+):
   ```powershell
   npm install
   ```
2. Copy `.env.job.example` to `.env.job` and set your PostgreSQL `DATABASE_URL` (local Postgres or Supabase free tier) and `DRY_RUN=true`.
3. Generate Prisma client, run migrations, and seed `system_settings`:
   ```powershell
   npm run db:generate
   npm run db:migrate
   npm run db:seed
   ```
4. Build TypeScript and run verification checks:
   ```powershell
   npm run typecheck
   npm run build
   npm run lint
   npm test
   ```
5. Start the server:
   ```powershell
   npm run dev
   ```
   Open `http://127.0.0.1:3000`.

## Zero-Cost Deployment Architecture

- **Backend & UI**: Render free tier (or equivalent Node.js host) running `npm run build && npm start`
- **Database**: Supabase PostgreSQL free tier (`DATABASE_URL` in environment secrets)
- **CI**: GitHub Actions ([.github/workflows/ci.yml](file:///D:/emailresponseplotter/.github/workflows/ci.yml)) running `db:generate`, `lint`, `typecheck`, `build`, and `test`
- **Production Secrets**: Set `NODE_ENV=production`, `DRY_RUN=false`, 64-char hex `TOKEN_ENCRYPTION_KEY` & `SESSION_SECRET`, `APP_AUTH_PASSWORD` (or `APP_AUTH_PASSWORD_HASH`), and HTTPS `APP_URL` / `GOOGLE_REDIRECT_URI`.
