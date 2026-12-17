import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { pendingMigration } from "./migrations";

/**
 * Preview environments: every card that reaches Review gets the whole app
 * running from its own branch, on its own ports, with its own database, so a
 * person can click through what the agents built before merging. It stops on
 * its own when the card leaves Review.
 *
 * Slot n uses web 5173+10n, api 3000+10n, Inngest 8288+10n and a database
 * named after the branch. Previews outlive the factory process; the registry
 * in .factory/previews.json is how the next run finds and stops them.
 */
export type Preview = {
  cardId: string; cardName: string; branch: string; slot: number; db: string; pids: number[]; ports: Ports; url: string; startedAt: string;
  /** The card's pending migration, applied on top of main's migrated and seeded database. */
  migrations?: string[];
};
export type Ports = { web: number; api: number; inngest: number };

export const portsFor = (slot: number): Ports => ({ web: 5173 + 10 * slot, api: 3000 + 10 * slot, inngest: 8288 + 10 * slot });
export const dbNameFor = (branch: string) => `preview_${branch.replace(/^card\//, "").replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`.slice(0, 60);

/** What the manager does to the outside world; run.ts wires the real ones, tests wire fakes. */
export type PreviewRuntime = {
  createDb(name: string): Promise<string>; // returns the DATABASE_URL
  dropDb(name: string): Promise<void>;
  seed(dir: string, env: Record<string, string>): Promise<void>;
  /**
   * Applies the card's pending schema change (its branch carries no migration)
   * to the database that `seed` migrated and filled from main, so the migration
   * meets existing data. Returns the migration files it applied.
   */
  applyPending?(dir: string, env: Record<string, string>): Promise<string[]>;
  launch(dir: string, name: string, cmd: string[], env: Record<string, string>): number; // returns a pid
  waitFor(url: string, timeoutMs: number): Promise<boolean>;
  alive(pid: number): boolean;
  kill(pid: number): void;
  /** Stops whatever is listening on these ports (a leftover dev server, an orphaned preview). */
  freePorts?(ports: number[]): Promise<number[]>;
};

export function previewManager(opts: { stateFile: string; slots: number; runtime: PreviewRuntime; log?: (m: string) => void }) {
  const rt = opts.runtime;
  const log = opts.log ?? (() => {});
  const load = (): Preview[] => (existsSync(opts.stateFile) ? (JSON.parse(readFileSync(opts.stateFile, "utf8")) as Preview[]) : []);
  const save = (list: Preview[]) => {
    mkdirSync(dirname(opts.stateFile), { recursive: true });
    writeFileSync(opts.stateFile, JSON.stringify(list, null, 2));
  };

  async function stop(p: Preview) {
    for (const pid of p.pids) if (rt.alive(pid)) rt.kill(pid);
    await rt.dropDb(p.db).catch((e) => log(`  could not drop ${p.db}: ${(e as Error).message}`));
    save(load().filter((x) => x.branch !== p.branch));
    log(`  ⏹ preview stopped: ${p.cardName}`);
  }

  return {
    list: load,
    stop,

    /** Starts (or restarts) the preview for a card. Evicts the oldest preview when every slot is taken. */
    async start(card: { id: string; name: string }, branch: string, dir: string): Promise<{ preview?: Preview; evicted?: Preview; error?: string }> {
      const existing = load().find((p) => p.branch === branch);
      if (existing) await stop(existing);
      let evicted: Preview | undefined;
      const taken = () => new Set(load().map((p) => p.slot));
      if (taken().size >= opts.slots) {
        evicted = [...load()].sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0]!;
        await stop(evicted);
      }
      const slot = [...Array(opts.slots).keys()].map((i) => i + 1).find((s) => !taken().has(s))!;
      const ports = portsFor(slot);
      const db = dbNameFor(branch);
      const pids: number[] = [];
      try {
        const freed = (await rt.freePorts?.([ports.web, ports.api, ports.inngest, ports.inngest + 1])) ?? [];
        if (freed.length) log(`  freed slot ${slot}: stopped pid ${freed.join(", ")}`);
        const DATABASE_URL = await rt.createDb(db);
        const env = {
          DATABASE_URL,
          PORT: String(ports.api),
          API_PORT: String(ports.api),
          WEB_PORT: String(ports.web),
          INNGEST_DEV: "true",
          INNGEST_BASE_URL: `http://localhost:${ports.inngest}`,
          INNGEST_DEVSERVER_URL: `http://localhost:${ports.inngest}`,
        };
        await rt.seed(dir, env);
        const migrations = rt.applyPending
          ? await rt.applyPending(dir, env).catch((e: Error) => {
              throw new Error(`The card's schema change failed on main's data: ${e.message}`);
            })
          : [];
        pids.push(rt.launch(dir, "api", ["bun", "server/index.ts"], env));
        pids.push(
          rt.launch(dir, "inngest", ["bunx", "inngest-cli", "dev", "--no-discovery", "-u", `http://localhost:${ports.api}/api/inngest`, "--port", String(ports.inngest), "--connect-gateway-port", String(ports.inngest + 1), "--connect-gateway-grpc-port", String(50052 + 10 * slot), "--connect-executor-grpc-port", String(50053 + 10 * slot)], env),
        );
        pids.push(rt.launch(dir, "web", ["bunx", "vite", "--config", "web/vite.config.ts", "--strictPort"], env));
        const url = `http://localhost:${ports.web}`;
        const preview: Preview = { cardId: card.id, cardName: card.name, branch, slot, db, pids, ports, url, startedAt: new Date().toISOString(), ...(migrations.length ? { migrations } : {}) };
        save([...load(), preview]);
        const up = (await rt.waitFor(`http://localhost:${ports.api}/api/health`, 60_000)) && (await rt.waitFor(url, 30_000));
        if (!up) {
          await stop(preview);
          return { evicted, error: `The app didn't come up on ${url}. Logs: .factory/previews/${slot}-*.log` };
        }
        log(`  ▶ preview: ${url}`);
        return { preview, evicted };
      } catch (e) {
        for (const pid of pids) if (rt.alive(pid)) rt.kill(pid);
        await rt.dropDb(db).catch(() => {});
        const err = e as Error & { code?: string; errors?: Error[] };
        const why = err.message || err.errors?.map((x) => x.message).join("; ") || err.code || String(e);
        return { evicted, error: /ECONNREFUSED/.test(why) || err.code === "ECONNREFUSED" ? `Postgres isn't reachable (${why}). Start it with \`bun run db:up\`.` : why };
      }
    },

    /** Stops every preview whose card is no longer in Review, or whose processes died. */
    async reconcile(cardIdsInReview: Set<string>) {
      const stopped: Preview[] = [];
      for (const p of load()) {
        if (!cardIdsInReview.has(p.cardId) || !p.pids.every((pid) => rt.alive(pid))) {
          await stop(p);
          stopped.push(p);
        }
      }
      return stopped;
    },
  };
}

export type PreviewManager = ReturnType<typeof previewManager>;

/** The real runtime: Postgres from DATABASE_URL, processes on this machine, logs in .factory/previews/. */
export function localRuntime(opts: { databaseUrl: string; logDir: string }): PreviewRuntime {
  const admin = () => {
    const u = new URL(opts.databaseUrl);
    u.pathname = "/postgres";
    return postgres(u.toString(), { max: 1, onnotice: () => {} });
  };
  mkdirSync(opts.logDir, { recursive: true });
  return {
    async createDb(name) {
      const sql = admin();
      try {
        await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        await sql.unsafe(`CREATE DATABASE "${name}"`);
      } finally {
        await sql.end();
      }
      const u = new URL(opts.databaseUrl);
      u.pathname = `/${name}`;
      return u.toString();
    },
    async dropDb(name) {
      const sql = admin();
      try {
        await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await sql.end();
      }
    },
    async seed(dir, env) {
      const p = Bun.spawn(["bun", "scripts/seed-catalog.ts"], { cwd: dir, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
      if ((await p.exited) !== 0) throw new Error(`Seeding the preview database failed: ${(await new Response(p.stderr).text()).slice(-800)}`);
    },
    async applyPending(dir, env) {
      // The branch has main's migrations only (card branches carry none), so `seed` migrated the database like main.
      const pending = await pendingMigration(dir);
      try {
        if (!pending.files.length) return [];
        const sql = postgres(env.DATABASE_URL!, { max: 1, onnotice: () => {} });
        try {
          await migrate(drizzle(sql), { migrationsFolder: pending.folder });
        } finally {
          await sql.end();
        }
        return pending.files;
      } finally {
        pending.dispose();
      }
    },
    launch(dir, name, cmd, env) {
      const slot = Number(env.API_PORT) / 10 - 300;
      const out = openSync(join(opts.logDir, `${slot}-${name}.log`), "w");
      // Its own process group, so stopping it also stops whatever it spawned (vite, inngest).
      const child = spawn(cmd[0]!, cmd.slice(1), { cwd: dir, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", out, out] });
      child.unref();
      return child.pid!;
    },
    async waitFor(url, timeoutMs) {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        try {
          if ((await fetch(url)).ok) return true;
        } catch {}
        await Bun.sleep(1000);
      }
      return false;
    },
    alive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    async freePorts(ports) {
      const p = Bun.spawn(["lsof", "-nP", "-t", ...ports.flatMap((port) => ["-i", `TCP:${port}`]), "-sTCP:LISTEN"], { stdout: "pipe", stderr: "ignore" });
      const pids = [...new Set((await new Response(p.stdout).text()).split("\n").map(Number).filter((n) => n > 0 && n !== process.pid))];
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
      if (pids.length) await Bun.sleep(500);
      return pids;
    },
    kill(pid) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
    },
  };
}
