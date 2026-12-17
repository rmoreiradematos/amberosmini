import { schemaDrift } from "./schema-drift";

/** `bun run db:drift`: fails when a Drizzle schema changed without its migration. */
const result = await schemaDrift(process.cwd());
(result.ok ? console.log : console.error)(result.output);
process.exit(result.ok ? 0 : 1);
