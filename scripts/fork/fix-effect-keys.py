#!/usr/bin/env python3
"""包名 t3 -> work-hub 后，Effect 的确定性 key（`"t3/assets/AssetSigner"`）要跟着改。
读 `pnpm typecheck` 日志里的 TS377049，按“期望 key”改对应行。可重复运行直到 typecheck 干净。
用法: python3 scripts/fork/fix-effect-keys.py typecheck.log"""
import re, sys, os
log = open(sys.argv[1], encoding="utf8", errors="replace").read()
log = re.sub(r"\x1b\[[0-9;]*m", "", log)
pat = re.compile(r"^(?:\.\./)?([^\s:()]+)(?:[:](\d+)[:](\d+) -|\((\d+),(\d+)\):) error TS377049: .*?expected key is `([^`]+)`", re.M)
fixed = 0
for f, l1, c1, l2, c2, key in pat.findall(log):
    line = l1 or l2
    path = f if os.path.exists(f) else os.path.join("apps/server", f) if os.path.exists(os.path.join("apps/server", f)) else f
    # 日志里路径是相对 apps/server 的 ../apps/server/... => 仓库根相对
    path = path.replace("../", "")
    if not os.path.exists(path):
        print("missing", path); continue
    lines = open(path, encoding="utf8").read().split("\n")
    i = int(line) - 1
    # key 字符串可能在报错行之后几行内
    for j in range(i, min(i + 6, len(lines))):
        m = re.search(r'"t3/[^"]*"|`t3/[^`]*`', lines[j])
        if m:
            q = m.group(0)[0]
            lines[j] = lines[j][:m.start()] + q + key + q + lines[j][m.end():]
            fixed += 1
            break
    else:
        print("no key near", path, line); continue
    open(path, "w", encoding="utf8").write("\n".join(lines))
print("fixed", fixed)
