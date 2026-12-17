#!/usr/bin/env python3
"""Dump git status/diff by reading objects when subprocess is blocked."""
from __future__ import annotations

import difflib
import struct
import subprocess
import sys
import zlib
from pathlib import Path

WT = Path(__file__).resolve().parent
GITDIR = Path(
    "/Users/rmoreiradematos/Documents/amberosmini/.git/worktrees/card-5229e561-curveball-re-evaluate-when-a-supplier-ca"
)
COMMON = (GITDIR / "commondir").read_text().strip()
COMMON_GIT = (GITDIR / COMMON).resolve() if not COMMON.startswith("/") else Path(COMMON)
HEAD_SHA = (COMMON_GIT / "refs/heads/card/5229e561-curveball-re-evaluate-when-a-supplier-ca").read_text().strip()
OUT = Path("/tmp/card-5229e561-git-dump.txt")


def run_git(args: list[str]) -> tuple[int, str, str]:
    try:
        r = subprocess.run(
            ["git", "-C", str(WT), *args],
            capture_output=True,
            text=True,
            timeout=120,
        )
        return r.returncode, r.stdout, r.stderr
    except Exception as e:
        return 1, "", f"{type(e).__name__}: {e}"


def read_loose(sha: str) -> bytes | None:
    path = COMMON_GIT / "objects" / sha[:2] / sha[2:]
    if not path.exists():
        return None
    return zlib.decompress(path.read_bytes())


def read_object(sha: str) -> bytes:
    raw = read_loose(sha)
    if raw is not None:
        return raw
    # try packs via git cat-file if available
    code, out, err = run_git(["cat-file", "-p", sha])
    if code == 0:
        # cat-file -p returns content without header; wrap loosely
        return b"blob " + str(len(out.encode())).encode() + b"\x00" + out.encode()
    raise FileNotFoundError(f"object {sha}: {err}")


def parse_commit(raw: bytes) -> dict:
    nul = raw.index(b"\x00")
    body = raw[nul + 1 :].decode()
    lines = body.split("\n")
    out: dict = {"parents": [], "message": ""}
    i = 0
    while i < len(lines) and lines[i]:
        line = lines[i]
        if line.startswith("tree "):
            out["tree"] = line[5:]
        elif line.startswith("parent "):
            out["parents"].append(line[7:])
        i += 1
    out["message"] = "\n".join(lines[i + 1 :]).rstrip("\n")
    return out


def parse_tree(raw: bytes) -> dict[str, tuple[str, str]]:
    nul = raw.index(b"\x00")
    data = raw[nul + 1 :]
    entries: dict[str, tuple[str, str]] = {}
    while data:
        sp = data.index(b" ")
        mode = data[:sp].decode()
        data = data[sp + 1 :]
        zn = data.index(b"\x00")
        name = data[:zn].decode()
        sha = data[zn + 1 : zn + 21].hex()
        data = data[zn + 21 :]
        entries[name] = (mode, sha)
    return entries


def blob_bytes(tree_sha: str, path: str) -> bytes | None:
    parts = path.split("/")
    sha = tree_sha
    for i, part in enumerate(parts):
        entries = parse_tree(read_object(sha))
        if part not in entries:
            return None
        mode, sha = entries[part]
        if i == len(parts) - 1:
            raw = read_object(sha)
            nul = raw.index(b"\x00")
            return raw[nul + 1 :]
    return None


def walk_tree(tree_sha: str, prefix: str = "") -> dict[str, str]:
    """path -> blob sha"""
    out: dict[str, str] = {}
    for name, (mode, sha) in parse_tree(read_object(tree_sha)).items():
        path = f"{prefix}{name}" if not prefix else f"{prefix}/{name}"
        if mode.startswith("40"):
            out.update(walk_tree(sha, path))
        else:
            out[path] = sha
    return out


def parse_index(index_path: Path) -> dict[str, dict]:
    data = index_path.read_bytes()
    sig, ver, count = struct.unpack(">4sII", data[:12])
    if sig != b"DIRC":
        raise ValueError("bad index")
    entries: dict[str, dict] = {}
    pos = 12
    for _ in range(count):
        if pos + 62 > len(data):
            break
        # skip to sha at offset 40 within entry (ctime..size = 40 bytes)
        sha = data[pos + 40 : pos + 60].hex()
        flags = struct.unpack(">H", data[pos + 60 : pos + 62])[0]
        namelen = flags & 0xFFF
        name_start = pos + 62
        if namelen == 0xFFF:
            end = data.index(b"\x00", name_start)
            name = data[name_start:end].decode()
            entry_end = end + 1
        else:
            name = data[name_start : name_start + namelen].decode()
            entry_end = name_start + namelen + 1
        # pad to 8-byte
        pad = (8 - (entry_end - pos) % 8) % 8
        pos = entry_end + pad
        entries[name] = {"sha": sha, "stage": (flags >> 12) & 3}
    return entries


def unified(a: str, b: str, path: str) -> str:
    al = a.splitlines(keepends=True)
    bl = b.splitlines(keepends=True)
    lines = list(
        difflib.unified_diff(al, bl, fromfile=f"a/{path}", tofile=f"b/{path}", n=3)
    )
    if not lines:
        return ""
    # git-like header
    header = f"diff --git a/{path} b/{path}\n"
    return header + "".join(lines)


def main() -> None:
    chunks: list[str] = []

    def add(title: str, body: str) -> None:
        chunks.append(f"======== {title} ========\n")
        chunks.append(body if body.endswith("\n") or body == "" else body + "\n")

    # Prefer real git
    code, out, err = run_git(["status"])
    if code == 0:
        add("git status", out + (err or ""))
        code2, out2, err2 = run_git(["diff"])
        add("git diff", out2 + (err2 or ""))
        code3, out3, err3 = run_git(["diff", "--cached"])
        add("git diff --cached", out3 + (err3 or ""))
        code4, out4, err4 = run_git(["diff", "--name-status", "HEAD"])
        add("git diff --name-status HEAD", out4 + (err4 or ""))
        OUT.write_text("".join(chunks))
        print(f"wrote {OUT} via subprocess git")
        return

    # Reconstruct
    note = f"(subprocess git failed: {err.strip() or code}; reconstructed from objects)\n"
    commit = parse_commit(read_object(HEAD_SHA))
    tree = commit["tree"]
    head_files = walk_tree(tree)
    index = parse_index(GITDIR / "index")

    # Working tree scan: union of head + index + known dirty candidates
    candidates = set(head_files) | set(index) 
    # also walk WT for tracked-ish source files
    for p in WT.rglob("*"):
        if not p.is_file():
            continue
        rel = str(p.relative_to(WT))
        if rel.startswith(".git") or "/node_modules/" in f"/{rel}/" or rel.startswith("node_modules"):
            continue
        if any(rel.startswith(x) for x in (".agent", "drizzle/meta")):
            candidates.add(rel)
        if rel in head_files or rel in index:
            candidates.add(rel)

    unstaged: list[str] = []
    staged: list[str] = []
    untracked: list[str] = []
    name_status: list[tuple[str, str]] = []

    unstaged_diff = []
    staged_diff = []

    for path in sorted(candidates):
        wt_path = WT / path
        head_sha = head_files.get(path)
        idx = index.get(path)
        idx_sha = idx["sha"] if idx else None

        if not wt_path.exists():
            if head_sha:
                name_status.append(("D", path))
                if idx_sha != head_sha:
                    # deleted in index or wt
                    pass
            continue

        if path.startswith("node_modules") or "/node_modules/" in path:
            continue

        try:
            work = wt_path.read_bytes()
        except Exception:
            continue

        # skip huge / binary-ish
        if b"\x00" in work[:1024]:
            continue

        work_text = work.decode("utf-8", errors="replace")
        head_text = ""
        if head_sha:
            blob = blob_bytes(tree, path)
            head_text = blob.decode("utf-8", errors="replace") if blob is not None else ""

        # staged: index vs HEAD
        if idx_sha and head_sha and idx_sha != head_sha:
            idx_blob = read_loose(idx_sha)
            if idx_blob:
                nul = idx_blob.index(b"\x00")
                idx_text = idx_blob[nul + 1 :].decode("utf-8", errors="replace")
            else:
                # fall back: compare using git hash-object style only via work if matched
                idx_text = head_text  # unknown
                codeh, oh, _ = run_git(["cat-file", "-p", idx_sha])
                if codeh == 0:
                    idx_text = oh
            d = unified(head_text, idx_text, path)
            if d:
                staged.append(path)
                staged_diff.append(d)
                name_status.append(("M", path))

        # unstaged: worktree vs index (or HEAD if same)
        compare_sha = idx_sha or head_sha
        compare_text = head_text
        if idx_sha and idx_sha != head_sha:
            idx_blob = read_loose(idx_sha)
            if idx_blob:
                nul = idx_blob.index(b"\x00")
                compare_text = idx_blob[nul + 1 :].decode("utf-8", errors="replace")
            else:
                codeh, oh, _ = run_git(["cat-file", "-p", idx_sha])
                if codeh == 0:
                    compare_text = oh

        if head_sha is None and path not in index:
            # potentially untracked source
            if path.endswith((".ts", ".tsx", ".sql", ".md", ".json", ".py")) and not path.startswith("."):
                untracked.append(path)
            continue

        if work_text != compare_text:
            d = unified(compare_text, work_text, path)
            if d:
                unstaged.append(path)
                unstaged_diff.append(d)
                if ("M", path) not in name_status and ("A", path) not in name_status:
                    name_status.append(("M", path))
        elif head_sha is None and idx_sha:
            name_status.append(("A", path))

    # Also detect work vs HEAD for name-status even if index matches work
    for path in sorted(set(head_files) | set(p for p, _ in [])):
        pass
    for path in sorted(candidates):
        wt_path = WT / path
        if not wt_path.exists() or path not in head_files:
            continue
        if path.startswith("node_modules"):
            continue
        try:
            work = wt_path.read_text(encoding="utf-8")
        except Exception:
            continue
        blob = blob_bytes(tree, path)
        if blob is None:
            continue
        head_text = blob.decode("utf-8", errors="replace")
        if work != head_text and not any(p == path for _, p in name_status):
            name_status.append(("M", path))

    status_lines = [
        f"On branch card/5229e561-curveball-re-evaluate-when-a-supplier-ca",
        note.rstrip(),
        "Changes to be committed:" if staged else "",
        '  (use "git restore --staged <file>..." to unstage)' if staged else "",
    ]
    if staged:
        for p in staged:
            status_lines.append(f"\tmodified:   {p}")
        status_lines.append("")
    if unstaged:
        status_lines.append("Changes not staged for commit:")
        status_lines.append('  (use "git add <file>..." to update what will be committed)')
        status_lines.append('  (use "git restore <file>..." to discard changes in working directory)')
        for p in unstaged:
            status_lines.append(f"\tmodified:   {p}")
        status_lines.append("")
    if untracked:
        status_lines.append("Untracked files:")
        status_lines.append('  (use "git add <file>..." to include in what will be committed)')
        for p in untracked:
            status_lines.append(f"\t{p}")
        status_lines.append("")
    if not staged and not unstaged and not untracked:
        status_lines.append("nothing to commit, working tree clean")
        status_lines.append("")

    add("git status", "\n".join([l for l in status_lines if l is not None]))
    add("git diff", "".join(unstaged_diff))
    add("git diff --cached", "".join(staged_diff))
    add(
        "git diff --name-status HEAD",
        "".join(f"{s}\t{p}\n" for s, p in sorted(set(name_status), key=lambda x: x[1])),
    )
    OUT.write_text("".join(chunks))
    print(f"wrote {OUT} reconstructed; head={HEAD_SHA[:7]} tree={tree[:7]}")


if __name__ == "__main__":
    main()
