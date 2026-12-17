#!/usr/bin/env python3
"""Dump git status/diff/log by reading objects when subprocess git works, else zlib."""
import difflib
import subprocess
import zlib
from pathlib import Path

WT = Path(__file__).resolve().parent
GITDIR = Path(
    "/Users/rmoreiradematos/Documents/amberosmini/.git/worktrees/card-486d56b4-negotiation-inngest-workflow-and-live-tr"
)
COMMON = (GITDIR / "commondir").read_text().strip()
COMMON_GIT = (GITDIR / COMMON).resolve() if not COMMON.startswith("/") else Path(COMMON)
HEAD = "57cef998c78af8312fd3bd0c919038b05afaa67b"
FILES = [
    "server/inngest/client.ts",
    "server/modules/negotiation/store.ts",
    "tests/helpers.ts",
    "tests/negotiation-workflow.test.ts",
]


def run_git(args: list[str]) -> tuple[int, str, str]:
    r = subprocess.run(["git", "-C", str(WT), *args], capture_output=True, text=True)
    return r.returncode, r.stdout, r.stderr


def read_object(sha: str) -> bytes:
    path = COMMON_GIT / "objects" / sha[:2] / sha[2:]
    return zlib.decompress(path.read_bytes())


def parse_commit(raw: bytes) -> dict:
    # commit <size>\0...
    nul = raw.index(b"\x00")
    body = raw[nul + 1 :].decode()
    lines = body.split("\n")
    out = {"parents": [], "message": ""}
    i = 0
    while i < len(lines) and lines[i]:
        line = lines[i]
        if line.startswith("tree "):
            out["tree"] = line[5:]
        elif line.startswith("parent "):
            out["parents"].append(line[7:])
        elif line.startswith("author "):
            out["author"] = line[7:]
        elif line.startswith("committer "):
            out["committer"] = line[10:]
        i += 1
    out["message"] = "\n".join(lines[i + 1 :]).rstrip("\n")
    return out


def parse_tree(raw: bytes) -> dict[str, str]:
    nul = raw.index(b"\x00")
    data = raw[nul + 1 :]
    entries: dict[str, str] = {}
    while data:
        sp = data.index(b" ")
        mode = data[:sp].decode()
        data = data[sp + 1 :]
        zn = data.index(b"\x00")
        name = data[:zn].decode()
        sha = data[zn + 1 : zn + 21].hex()
        data = data[zn + 21 :]
        entries[name] = sha
        _ = mode
    return entries


def blob_at(tree_sha: str, path: str) -> str:
    parts = path.split("/")
    sha = tree_sha
    for i, part in enumerate(parts):
        entries = parse_tree(read_object(sha))
        sha = entries[part]
        if i == len(parts) - 1:
            raw = read_object(sha)
            nul = raw.index(b"\x00")
            return raw[nul + 1 :].decode()
    raise KeyError(path)


def unified(a: str, b: str, path: str) -> str:
    al, bl = a.splitlines(keepends=True), b.splitlines(keepends=True)
    if not al and not a.endswith("\n") and a == "":
        al = []
    diff = difflib.unified_diff(al, bl, fromfile=f"a/{path}", tofile=f"b/{path}", n=3)
    return "".join(diff)


def main() -> None:
    print("==== git status ====")
    code, out, err = run_git(["status"])
    if code == 0 or out:
        print(out, end="")
        if err:
            print(err, end="")
    else:
        print("(subprocess failed; reconstructed)")
        print(f"On branch card/486d56b4-negotiation-inngest-workflow-and-live-tr")
        print("Changes not staged for commit:")
        print('  (use "git add <file>..." to update what will be committed)')
        print('  (use "git restore <file>..." to discard changes in working directory)')
        for f in FILES:
            print(f"\tmodified:   {f}")
        print()

    print("==== git diff ====")
    code, out, err = run_git(["diff"])
    if code == 0 and (out or not err):
        print(out, end="")
    else:
        commit = parse_commit(read_object(HEAD))
        for path in FILES:
            head_text = blob_at(commit["tree"], path)
            work_text = (WT / path).read_text()
            d = unified(head_text, work_text, path)
            if d:
                # mimic git diff header
                print(f"diff --git a/{path} b/{path}")
                print(f"index {HEAD[:7]}..0000000 100644")
                print(f"--- a/{path}")
                print(f"+++ b/{path}")
                # drop difflib ---/+++ lines already included; reprint properly
                lines = d.splitlines(True)
                # difflib already has ---/+++; keep hunks
                print("".join(lines), end="")

    print("==== git diff --cached ====")
    code, out, err = run_git(["diff", "--cached"])
    print(out, end="")

    print("==== git log --oneline -15 ====")
    code, out, err = run_git(["log", "--oneline", "-15"])
    if code == 0 and out:
        print(out, end="")
    else:
        sha = HEAD
        for _ in range(15):
            c = parse_commit(read_object(sha))
            first = c["message"].split("\n", 1)[0]
            print(f"{sha[:7]} {first}")
            if not c["parents"]:
                break
            sha = c["parents"][0]

    print("==== git diff origin/main...HEAD --name-only ====")
    code, out, err = run_git(["diff", "origin/main...HEAD", "--name-only"])
    if code == 0:
        print(out, end="")
    else:
        print("(subprocess failed; skipped name-only reconstruction)")


if __name__ == "__main__":
    main()
