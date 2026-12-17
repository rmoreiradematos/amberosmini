import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "./agent";

/**
 * The mandatory security gate: Cloudflare's security-audit skill in diff
 * review mode (https://github.com/cloudflare/security-audit-skill,
 * DIFF-REVIEW.md). One read-only agent reviews the card's change against the
 * base branch; the skill's own gate decides pass or block. Nothing is merged
 * or offered for merge without it.
 *
 * The skill is used from a copy pinned to one commit, outside every worktree,
 * so a change can't edit the instructions that review it.
 */
export const SKILL_REPO = "https://github.com/cloudflare/security-audit-skill.git";
export const SKILL_COMMIT = "0f8d276b99c3d6ad50bd37c919d8ee76f92c5ba9";

export type SecurityResult =
  /** pass: nothing blocks. skipped: the change has nothing to review (docs, tests, lockfiles). */
  | { status: "pass" | "skipped"; comment: string; costUsd: number }
  | { status: "blocked"; comment: string; costUsd: number }
  /** The review didn't complete (malformed output, or it covered only part of the change): fail closed. */
  | { status: "failed"; comment: string; costUsd: number }
  | { status: "limited"; resetsAt?: number; sessionId?: string; costUsd: number };

export type SecurityReview = (req: { dir: string; base: string }) => Promise<SecurityResult>;

async function run(cwd: string, cmd: string[]) {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

/** Clones the skill at the pinned commit once; later runs reuse it. */
export async function ensureSkill(home: string) {
  const dir = join(home, "security-audit-skill");
  const skill = join(dir, "skills", "security-audit");
  if (existsSync(join(skill, "diff-review", "gate.cjs"))) {
    const head = await run(dir, ["git", "rev-parse", "HEAD"]);
    if (head.out === SKILL_COMMIT) return skill;
  }
  mkdirSync(home, { recursive: true });
  if (!existsSync(join(dir, ".git"))) {
    const clone = await run(home, ["git", "clone", "--quiet", SKILL_REPO, dir]);
    if (clone.code !== 0) throw new Error(`Couldn't download the security skill: ${clone.err}`);
  } else await run(dir, ["git", "fetch", "--quiet", "origin"]);
  const checkout = await run(dir, ["git", "-c", "advice.detachedHead=false", "checkout", "--quiet", SKILL_COMMIT]);
  if (checkout.code !== 0) throw new Error(`Couldn't pin the security skill to ${SKILL_COMMIT}: ${checkout.err}`);
  return skill;
}

export function cloudflareSecurity(opts: { home: string; agent: Agent; model: string; failOn?: string; maxDiffBytes?: number }): SecurityReview {
  return async ({ dir, base }) => {
    const skill = await ensureSkill(opts.home);
    const out = mkdtempSync(join(tmpdir(), "security-review-"));
    const packet = join(out, "review-packet.md");
    const meta = join(out, "review-meta.json");

    // 1. The packet: the skill's instructions, the threat model if there is one, and the change from the merge base.
    const build = await run(dir, ["bun", join(skill, "diff-review", "build-packet.cjs"), "--repo", dir, "--base", base, "--head", "HEAD", "--out", packet, "--meta", meta, "--max-diff-bytes", String(opts.maxDiffBytes ?? 160_000)]);
    if (build.code === 10) return { status: "skipped", comment: `🛡️ **Security review** (Cloudflare security-audit, diff mode): nothing to review. ${build.out}`, costUsd: 0 };
    if (build.code !== 0) return { status: "failed", comment: `🛡️ **Security review** couldn't build its packet: ${build.err || build.out}`, costUsd: 0 };

    // 2. One reviewer with read-only tools and nothing else: no shell, no writes, no network.
    const review = await opts.agent({ cwd: dir, prompt: readFileSync(packet, "utf8"), system: "", tools: ["Read", "Glob", "Grep"], model: opts.model, maxTurns: 60 });
    if (review.limited) return { status: "limited", resetsAt: review.limited.resetsAt, sessionId: review.sessionId, costUsd: review.costUsd };
    await Bun.write(join(out, "review-output.txt"), review.ok ? review.text : "");

    // 3. The skill's gate decides, with its own exit codes.
    const comment = join(out, "review-comment.md");
    const gate = await run(dir, ["bun", join(skill, "diff-review", "gate.cjs"), "--input", join(out, "review-output.txt"), "--meta", meta, "--repo", dir, "--fail-on", opts.failOn ?? "high", "--markdown", comment, "--json", join(out, "review-result.json")]);
    const text = existsSync(comment) ? readFileSync(comment, "utf8") : gate.err || gate.out;
    const status = gate.code === 0 ? "pass" : gate.code === 1 ? "blocked" : "failed";
    return { status, comment: text, costUsd: review.costUsd };
  };
}
