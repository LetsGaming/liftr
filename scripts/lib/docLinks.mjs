import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist"]);
const UNTRACKED_DIRS = ["docs/audits/", "docs/plans/", "docs/superpowers/", ".superpowers/"];
const PATH_ROOTS = ["packages", "scripts", "docs", "tests", ".github"];
const PATH_REF = new RegExp(`^(?:${PATH_ROOTS.map((r) => r.replace(".", "\\.")).join("|")})/[A-Za-z0-9_./@()-]+\\.[A-Za-z0-9]+(?::\\d+(?:-\\d+)?)?(?:#[\\w-]+)?$`);
const ENV_NAME = /\b(LIFTR_[A-Z0-9_]+|PORT)\b/g;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const rel = (root, file) => path.relative(root, file).split(path.sep).join("/");

export function listDocFiles(root) {
  const files = [];
  for (const name of ["README.md", "CLAUDE.md"]) {
    if (existsSync(path.join(root, name))) files.push(path.join(root, name));
  }
  const docsDir = path.join(root, "docs");
  if (existsSync(docsDir)) {
    for (const file of walk(docsDir)) {
      const r = rel(root, file);
      if (!r.endsWith(".md")) continue;
      if (UNTRACKED_DIRS.some((d) => r.startsWith(d))) continue;
      files.push(file);
    }
  }
  const pkgDir = path.join(root, "packages");
  if (existsSync(pkgDir)) {
    for (const name of readdirSync(pkgDir)) {
      const readme = path.join(pkgDir, name, "README.md");
      if (existsSync(readme)) files.push(readme);
    }
  }
  return files;
}

/** Replaces fenced code blocks with blank lines so line numbers stay stable. */
export function stripFences(text) {
  const out = [];
  let fence = null;
  for (const line of text.split("\n")) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence === null && m) {
      fence = m[1][0];
      out.push("");
    } else if (fence !== null && m && m[1][0] === fence) {
      fence = null;
      out.push("");
    } else out.push(fence === null ? line : "");
  }
  return out.join("\n");
}

function plainHeading(text) {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*~]/g, "")
    .trim();
}

export function slugify(heading) {
  return plainHeading(heading)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replace(/ /g, "-");
}

export function headingSlugs(text) {
  const seen = new Map();
  const slugs = new Set();
  for (const line of stripFences(text).split("\n")) {
    const m = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = slugify(m[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  return slugs;
}

function* linesOf(text) {
  const lines = stripFences(text).split("\n");
  for (let i = 0; i < lines.length; i++) yield [i + 1, lines[i]];
}

export function extractLinks(text) {
  const links = [];
  for (const [line, raw] of linesOf(text)) {
    const noCode = raw.replace(/`[^`]*`/g, (s) => " ".repeat(s.length));
    for (const m of noCode.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      links.push({ line, target: m[1] });
    }
  }
  return links;
}

export function extractCodePaths(text) {
  const found = [];
  for (const [line, raw] of linesOf(text)) {
    for (const m of raw.matchAll(/`([^`]+)`/g)) {
      const span = m[1].trim();
      if (PATH_REF.test(span)) found.push({ line, ref: span.replace(/#[\w-]+$/, "").replace(/:\d+(?:-\d+)?$/, "") });
    }
  }
  return found;
}

/** Paths that git ignores (build output, local config) may legitimately not exist in a checkout. */
function gitIgnored(root, refs) {
  if (refs.length === 0) return new Set();
  const run = spawnSync("git", ["check-ignore", "--stdin"], { cwd: root, input: refs.join("\n"), encoding: "utf8" });
  if (run.error || run.status === 128) return new Set();
  return new Set(run.stdout.split("\n").map((l) => l.trim()).filter(Boolean));
}

const isExternal = (t) => /^[a-z][a-z0-9+.-]*:/i.test(t);

export function checkLinksAndPaths(root, files) {
  const links = [];
  const anchors = [];
  const paths = [];
  const untracked = [];
  const slugCache = new Map();
  const slugsOf = (file) => {
    if (!slugCache.has(file)) slugCache.set(file, headingSlugs(readFileSync(file, "utf8")));
    return slugCache.get(file);
  };
  for (const file of files) {
    const from = rel(root, file);
    const text = readFileSync(file, "utf8");
    for (const { line, target } of extractLinks(text)) {
      if (isExternal(target)) continue;
      const [pathPart, fragmentRaw] = target.split("#");
      let fragment = fragmentRaw;
      try {
        if (fragment) fragment = decodeURIComponent(fragment);
      } catch {
        // keep the raw fragment
      }
      const targetFile = pathPart === "" ? file : path.resolve(path.dirname(file), decodeURIComponent(pathPart));
      const targetRel = rel(root, targetFile);
      if (UNTRACKED_DIRS.some((d) => `${targetRel}/`.startsWith(d) || targetRel.startsWith(d))) {
        untracked.push({ file: from, line, target });
        continue;
      }
      if (!existsSync(targetFile)) {
        links.push({ file: from, line, target });
        continue;
      }
      if (fragment && targetFile.endsWith(".md") && statSync(targetFile).isFile() && !slugsOf(targetFile).has(fragment.toLowerCase())) {
        anchors.push({ file: from, line, target });
      }
    }
    for (const { line, ref } of extractCodePaths(text)) {
      if (UNTRACKED_DIRS.some((d) => ref.startsWith(d))) {
        untracked.push({ file: from, line, target: ref });
      } else if (!existsSync(path.join(root, ref))) {
        paths.push({ file: from, line, target: ref });
      }
    }
  }
  const ignored = gitIgnored(root, [...new Set(paths.map((p) => p.target))]);
  return { links, anchors, paths: paths.filter((p) => !ignored.has(p.target)), untracked };
}

function readIfExists(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function sourceFiles(root) {
  const out = [];
  for (const dir of ["packages", "scripts"]) {
    const full = path.join(root, dir);
    if (existsSync(full)) out.push(...walk(full).filter((f) => /\.(ts|mjs|js|gradle|vue)$/.test(f) && !f.includes(`${path.sep}tests${path.sep}`)));
  }
  return out;
}

function envNames(text) {
  return new Set([...text.matchAll(ENV_NAME)].map((m) => m[1]));
}

/** Warnings only: names docs mention that no source defines, and names defined but undocumented. */
export function checkEnv(root, files) {
  const defined = new Set();
  const defining = [path.join(root, ".env.example"), path.join(root, "docker-compose.yml"), ...sourceFiles(root)];
  for (const f of defining) for (const n of envNames(readIfExists(f))) defined.add(n);
  const documented = new Map();
  const scoped = files.filter((f) => {
    const r = rel(root, f);
    return r === "README.md" || r.startsWith("docs/operations/") || r === "docs/reference/environment-variables.md";
  });
  for (const file of scoped) {
    for (const [line, raw] of linesOf(readFileSync(file, "utf8"))) {
      for (const name of envNames(raw)) {
        if (!documented.has(name)) documented.set(name, { file: rel(root, file), line });
      }
    }
  }
  const unknown = [...documented].filter(([n]) => !defined.has(n)).map(([name, at]) => ({ name, ...at }));
  const undocumented = [...defined].filter((n) => !documented.has(n)).map((name) => ({ name }));
  return { unknown, undocumented };
}

function actualHealthKeys(root) {
  const app = readIfExists(path.join(root, "packages/server/src/app.ts"));
  const m = /healthResponse\s*=\s*z\.object\(\{([^}]*)\}\)/.exec(app);
  if (!m) return null;
  return [...m[1].matchAll(/(\w+)\s*:/g)].map((k) => k[1]).sort();
}

export function checkHealthShape(root, files) {
  if (!existsSync(path.join(root, "packages/server/src/app.ts"))) return [];
  const actual = actualHealthKeys(root);
  if (actual === null) return [{ file: "packages/server/src/app.ts", line: 0, message: "health response schema (healthResponse) not found" }];
  const findings = [];
  for (const file of files) {
    const text = stripFences(readFileSync(file, "utf8"));
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const window = lines.slice(i, i + 3).join(" ");
      if (!lines[i].includes("/api/health")) continue;
      let keys = null;
      const obj = /\/api\/health[^{]{0,80}`\s*\{([^}]*)\}\s*`|`\s*\{([^}]*)\}\s*`/.exec(window);
      const list = /JSON object with\s+(.+?)(?:\s*\(|\.\s|$)/.exec(window);
      if (obj && /\bok\b|\bstatus\b|service|version/.test(obj[1] ?? obj[2])) {
        keys = [...(obj[1] ?? obj[2]).matchAll(/(\w+)\s*:/g)].map((k) => k[1]);
      } else if (list) {
        keys = [...list[1].matchAll(/`(\w+)`/g)].map((k) => k[1]);
      }
      if (keys === null || keys.length === 0) continue;
      keys.sort();
      if (keys.join(",") !== actual.join(",")) {
        findings.push({ file: rel(root, file), line: i + 1, message: `documents {${keys.join(", ")}}, GET /api/health returns {${actual.join(", ")}}` });
      }
    }
  }
  return findings;
}

function countClientRoutes(root) {
  const router = readIfExists(path.join(root, "packages/client/src/router.ts"));
  if (router === "") return null;
  return [...router.matchAll(/^\s*\{?\s*path:\s*["'`]/gm)].length;
}

export function checkRouteCount(root, files) {
  const actual = countClientRoutes(root);
  const findings = [];
  if (actual === null) return findings;
  for (const file of files) {
    const lines = stripFences(readFileSync(file, "utf8")).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const window = lines.slice(Math.max(0, i - 1), i + 2).join(" ");
      if (!/router\.ts/.test(window)) continue;
      for (const m of lines[i].matchAll(/\b(\d+)\s+(?:client\s+)?routes\b/g)) {
        if (Number(m[1]) !== actual) {
          findings.push({ file: rel(root, file), line: i + 1, message: `states ${m[1]} routes, router.ts registers ${actual}` });
        }
      }
    }
  }
  return findings;
}

export function runChecks(root) {
  const files = listDocFiles(root);
  return {
    files: files.length,
    ...checkLinksAndPaths(root, files),
    health: checkHealthShape(root, files),
    routeCount: checkRouteCount(root, files),
    env: checkEnv(root, files),
  };
}

export function formatReport(result) {
  const out = [];
  const section = (title, items, fmt) => {
    if (items.length === 0) return;
    out.push(`${title} (${items.length})`);
    for (const i of items) out.push(`  ${fmt(i)}`);
  };
  const at = (i) => `${i.file}:${i.line}`;
  section("Broken relative links", result.links, (i) => `${at(i)} -> ${i.target}`);
  section("Broken anchors", result.anchors, (i) => `${at(i)} -> ${i.target}`);
  section("Missing code paths", result.paths, (i) => `${at(i)} -> ${i.target}`);
  section("References into untracked folders", result.untracked, (i) => `${at(i)} -> ${i.target}`);
  section("Health response shape", result.health, (i) => `${at(i)} ${i.message}`);
  section("Route count", result.routeCount, (i) => `${at(i)} ${i.message}`);
  section("Warning: env names in docs that no source defines", result.env.unknown, (i) => `${i.file}:${i.line} ${i.name}`);
  section("Warning: env names defined but not in the docs", result.env.undocumented, (i) => i.name);
  return out.join("\n");
}

export function failureCount(result) {
  return result.links.length + result.anchors.length + result.paths.length + result.untracked.length + result.health.length + result.routeCount.length;
}
