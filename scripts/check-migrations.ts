import { checkMigrations, pendingMigrations } from "./migration-lint";

/** `bun run check:migrations`: lints every migration not yet on the base branch (main, or MIGRATIONS_BASE). */
const base = process.env.MIGRATIONS_BASE ?? "main";
const result = checkMigrations(await pendingMigrations(process.cwd(), base), base);
(result.ok ? console.log : console.error)(result.output);
process.exit(result.ok ? 0 : 1);
