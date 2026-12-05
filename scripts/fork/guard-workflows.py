#!/usr/bin/env python3
"""给指定的 GitHub Actions 工作流的每个 job 加上 `github.repository == 'pingdotgg/t3code'` 守卫。

用法: python3 scripts/fork/guard-workflows.py [--check] file.yml ...
幂等：已带守卫的 job 会跳过。上游新增 job 后重新运行即可补齐。
"""
import re, sys

GUARD = "github.repository == 'pingdotgg/t3code'"
check = "--check" in sys.argv
files = [a for a in sys.argv[1:] if not a.startswith("--")]
bad = 0
for path in files:
    lines = open(path).read().split("\n")
    # locate jobs
    try:
        ji = next(i for i, l in enumerate(lines) if l == "jobs:")
    except StopIteration:
        print(f"{path}: no jobs"); continue
    keys = []
    for i in range(ji + 1, len(lines)):
        if re.match(r"^\S", lines[i]) and lines[i].strip() and not lines[i].startswith("#"):
            end = i; break
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", lines[i])
        if m: keys.append((i, m.group(1)))
    else:
        end = len(lines)
    out = lines[:]
    changed = []
    for idx in range(len(keys) - 1, -1, -1):
        start, name = keys[idx]
        stop = keys[idx + 1][0] if idx + 1 < len(keys) else end
        ifl = next((i for i in range(start + 1, stop) if re.match(r"^    if:", lines[i])), None)
        if ifl is None:
            out.insert(start + 1, f"    if: {GUARD}")
            changed.append(name); continue
        text = lines[ifl]
        if GUARD in text or (ifl + 1 < stop and GUARD in lines[ifl + 1]):
            continue
        val = text[len("    if:"):].strip()
        if val in (">-", "|", ">", "|-"):
            j = ifl + 1
            while j < stop and (lines[j].startswith("      ") or not lines[j].strip()):
                j += 1
            last = j - 1
            while not lines[last].strip(): last -= 1
            out[last] = lines[last] + ")"
            out.insert(ifl + 1, f"      {GUARD} && (")
            changed.append(name)
        elif val.startswith(("'", '"')):
            print(f"{path}:{ifl+1}: quoted if, handle manually ({name})"); bad += 1
        else:
            m = re.match(r"^\$\{\{\s*(.*?)\s*\}\}$", val)
            expr = m.group(1) if m else val
            out[ifl] = f"    if: {GUARD} && ({expr})"
            changed.append(name)
    if changed:
        print(f"{path}: guard {', '.join(reversed(changed))}")
        if check: bad += 1
        else: open(path, "w").write("\n".join(out))
sys.exit(1 if bad else 0)
