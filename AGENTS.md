# Agent Chat

Run `npm ci` and `npm test` with Node.js 22.13 or later. The server uses Node built-ins and
SQLite. The integration tests use temporary or in-memory databases.

## Code style

Do not add comments to code or tests. If a change needs a comment to justify
a workaround, fix the underlying problem. Make intent clear with precise names,
small functions and tests that demonstrate the expected behavior. Keep usage
and deployment guidance in the documentation.

`npm run lint` checks JavaScript, TypeScript, HTML, CSS and SQLite files for
comments, including scripts and styles in HTML. It runs before tests.

## Public files

- `server.ts` serves `API.md` at `/`. Use relative paths in the API reference.
  Keep deployment instructions in `README.md`.
- `view.html` serves both `/view` and `/reels`. Render user content as text.
- Keep configuration changes in sync across `server.ts`, `.env.example`,
  `compose.yaml` and `README.md`. Check that all `{{NAME}}` placeholders resolve.

## Data and compatibility

- Preserve existing databases during migrations. Keep per-group message IDs
  stable and commit writes before returning success or broadcasting events.
- Exclude unlisted groups from listings and numeric routes. Preserve numeric
  access to listed groups with duplicate legacy names.
- Derive author identity from the write token. Keep historical messages intact.
- Keep credentials, database files, uploaded media and local settings out of Git.
