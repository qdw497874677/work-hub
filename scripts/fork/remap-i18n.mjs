#!/usr/bin/env node
// After rebrand.mjs and `gt generate`: moves old translations onto the new i18n hash keys.
// Usage: node scripts/fork/remap-i18n.mjs [<pre-rebrand git ref, default HEAD>]. See docs/fork/UPSTREAM.md.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { applyRules } from "./rebrand.mjs";

const base = process.argv[2] ?? "HEAD";
const apps = ["web", "mobile", "desktop"];
const locales = ["de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"];
const gitJson = (path) =>
  JSON.parse(
    NodeChildProcess.execFileSync("git", ["show", `${base}:${path}`], { maxBuffer: 1 << 28 }),
  );
const rebrandValue = (v, file = "") => JSON.parse(applyRules(JSON.stringify(v), file));

for (const app of apps) {
  const dir = `apps/${app}/src/i18n/translations`;
  const oldEn = gitJson(`${dir}/en.json`);
  const newEn = JSON.parse(NodeFS.readFileSync(`${dir}/en.json`, "utf8"));
  const byValue = new Map();
  for (const [k, v] of Object.entries(newEn)) {
    if (k in oldEn) continue;
    const s = JSON.stringify(v);
    byValue.set(s, [...(byValue.get(s) ?? []), k]);
  }
  const map = new Map(); // oldKey -> newKey
  for (const [k, v] of Object.entries(oldEn)) {
    if (k in newEn) continue;
    const s = JSON.stringify(rebrandValue(v));
    const q = byValue.get(s);
    if (q?.length) map.set(k, q.shift());
  }
  const unmapped = Object.keys(oldEn).filter((k) => !(k in newEn) && !map.has(k));
  for (const l of locales) {
    const oldLoc = gitJson(`${dir}/${l}.json`);
    const cur = JSON.parse(NodeFS.readFileSync(`${dir}/${l}.json`, "utf8"));
    for (const [ok, nk] of map)
      if (ok in oldLoc) cur[nk] = rebrandValue(oldLoc[ok], `i18n/translations/${l}.json`);
    // 未改 key 的译文里也可能带 T3 字样（旧译文里的品牌名）
    for (const k of Object.keys(cur))
      if (k in oldLoc && k in newEn) cur[k] = rebrandValue(cur[k], `i18n/translations/${l}.json`);
    const ordered = Object.fromEntries(Object.keys(newEn).map((k) => [k, cur[k]]));
    NodeFS.writeFileSync(`${dir}/${l}.json`, JSON.stringify(ordered, null, 2) + "\n");
  }
  console.log(`${app}: ${map.size} keys remapped, ${unmapped.length} unmapped`);
}
