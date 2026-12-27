import { clearProjectEnv } from './test-env';

// Bun test mode does not load .env.local, but project settings inject secrets
// into the shell. Clear them before any test file loads so every run sees the
// same environment. Explicit Postgres test opt-ins are preserved.
clearProjectEnv(process.env);
