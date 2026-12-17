import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dbNameFor, portsFor, previewManager, type PreviewRuntime } from "../factory/preview";

/** A runtime that records what it would do, with processes as numbers in a set. */
function fakeRuntime(opts: { up?: boolean } = {}) {
  let next = 100;
  const running = new Set<number>();
  const dbs = new Set<string>();
  const launched: { name: string; cmd: string[]; env: Record<string, string> }[] = [];
  const rt: PreviewRuntime = {
    createDb: async (n) => (dbs.add(n), `postgres://localhost/${n}`),
    dropDb: async (n) => void dbs.delete(n),
    seed: async () => {},
    launch: (_dir, name, cmd, env) => (launched.push({ name, cmd, env }), running.add(++next), next),
    waitFor: async () => opts.up ?? true,
    alive: (pid) => running.has(pid),
    kill: (pid) => void running.delete(pid),
  };
  return { rt, running, dbs, launched };
}

const manager = (rt: PreviewRuntime, slots = 2) => previewManager({ stateFile: join(mkdtempSync(join(tmpdir(), "pv-")), "previews.json"), slots, runtime: rt });
const card = (n: number) => ({ id: `c${n}`, name: `Card ${n}` });

describe("preview environments", () => {
  test("each card gets its own ports, database and processes", async () => {
    const f = fakeRuntime();
    const m = manager(f.rt);
    const a = (await m.start(card(1), "card/s1-one", "/w/1")).preview!;
    const b = (await m.start(card(2), "card/s2-two", "/w/2")).preview!;
    expect(a.ports).toEqual(portsFor(1));
    expect(b.ports).toEqual(portsFor(2));
    expect(a.url).toBe("http://localhost:5183");
    expect([...f.dbs].sort()).toEqual([dbNameFor("card/s1-one"), dbNameFor("card/s2-two")]);
    expect(f.running.size).toBe(6); // api, inngest, web × 2
    const api = f.launched.find((l) => l.name === "api")!;
    expect(api.env.PORT).toBe("3010");
    expect(api.env.INNGEST_BASE_URL).toBe("http://localhost:8298");
    expect(f.launched.find((l) => l.name === "web")!.env.WEB_PORT).toBe("5183");
  });

  test("when every slot is taken the oldest preview makes room", async () => {
    const f = fakeRuntime();
    const m = manager(f.rt, 2);
    await m.start(card(1), "card/s1-one", "/w/1");
    await m.start(card(2), "card/s2-two", "/w/2");
    const r = await m.start(card(3), "card/s3-three", "/w/3");
    expect(r.evicted?.cardId).toBe("c1");
    expect(r.preview?.slot).toBe(1);
    expect(m.list().map((p) => p.cardId).sort()).toEqual(["c2", "c3"]);
    expect(f.dbs.has(dbNameFor("card/s1-one"))).toBe(false);
  });

  test("a preview stops when its card leaves Review, or when its processes died", async () => {
    const f = fakeRuntime();
    const m = manager(f.rt);
    await m.start(card(1), "card/s1-one", "/w/1");
    const two = (await m.start(card(2), "card/s2-two", "/w/2")).preview!;
    expect((await m.reconcile(new Set(["c1", "c2"]))).length).toBe(0);
    f.running.delete(two.pids[0]!); // the API crashed
    expect((await m.reconcile(new Set(["c1", "c2"]))).map((p) => p.cardId)).toEqual(["c2"]);
    expect((await m.reconcile(new Set())).map((p) => p.cardId)).toEqual(["c1"]);
    expect(m.list()).toEqual([]);
    expect(f.running.size).toBe(0);
    expect(f.dbs.size).toBe(0);
  });

  test("a preview that never comes up is cleaned away and reported", async () => {
    const f = fakeRuntime({ up: false });
    const m = manager(f.rt);
    const r = await m.start(card(1), "card/s1-one", "/w/1");
    expect(r.preview).toBeUndefined();
    expect(r.error).toContain("didn't come up");
    expect(m.list()).toEqual([]);
    expect(f.running.size).toBe(0);
    expect(f.dbs.size).toBe(0);
  });

  test("whatever holds the slot's ports is stopped before the preview starts", async () => {
    const f = fakeRuntime();
    const asked: number[][] = [];
    const m = manager({ ...f.rt, freePorts: async (ports) => (asked.push(ports), [4242]) });
    await m.start(card(1), "card/s1-one", "/w/1");
    expect(asked).toEqual([[5183, 3010, 8298, 8299]]);
  });

  test("restarting a card's preview replaces it instead of taking a second slot", async () => {
    const f = fakeRuntime();
    const m = manager(f.rt);
    await m.start(card(1), "card/s1-one", "/w/1");
    await m.start(card(1), "card/s1-one", "/w/1");
    expect(m.list()).toHaveLength(1);
    expect(f.running.size).toBe(3);
  });
});

test("a preview that can't reach Postgres says so", async () => {
  const f = fakeRuntime();
  const refused = Object.assign(new AggregateError([new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")], ""), { code: "ECONNREFUSED" });
  const m = manager({ ...f.rt, createDb: async () => { throw refused; } });
  const r = await m.start(card(1), "card/s1-one", "/w/1");
  expect(r.error).toContain("Postgres isn't reachable");
  expect(r.error).toContain("bun run db:up");
});
