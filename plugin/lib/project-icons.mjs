// A project's own icon, found in its folder: what you'd recognize the app by. The Prtl agent sends what it finds
// here with the project's numbers, as small PNGs, and Prtl shows the best one wherever the project shows.
//
// Looked for, best first: an Icon Composer .icon and an Xcode app icon set, an Android launcher icon, the icon an
// Expo, Tauri or Electron app is built with, the icons a web app's manifest and pages name, favicons, then a logo. With
// nothing in the folder, the project's website (package.json's homepage, or the GitHub repo's) is asked for its icon.
//
// macOS does the converting: ictool (in Xcode) draws a .icon, sips turns everything else (svg, ico, icns, webp) into a
// PNG. Nothing here throws: a file that can't be read or drawn is skipped.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, posix, resolve } from "node:path";

/** Sent at this size: 3x of the largest place an icon shows. */
const SIZE = 256;
const MAX_ICONS = 6;
/** The share of its square a Mac app icon fills (824 of 1024 pt in Apple's template). */
const MAC_ICON_FILLS = 0.805;
const MAX_SOURCE_BYTES = 30_000_000;

const out = (cmd, args, opts = {}) =>
  new Promise((res, rej) => execFile(cmd, args, { timeout: 20_000, maxBuffer: 32 * 1024 * 1024, ...opts }, (err, so) => (err ? rej(err) : res(String(so ?? "")))));

/** The project's files, as git sees them (never node_modules or build output). */
async function files(root) {
  const text = await out("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  return [...new Set(text.split("\0").filter(Boolean))];
}

const json = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/** Paths that are about something else than the app itself. */
const ASIDE = /(^|[/_.-])(tests?|specs?|__tests__|fixtures?|examples?|samples?|demos?|docs?|vendor|third[-_]?party|pods|carthage|node_modules|dist|build|out|templates?|storybook|e2e|playground|archive|legacy|old)([/_.-]|$)/i;
/** Variants of the same icon you don't ship with. */
const VARIANT = /(^|[/_.-])(dev|debug|beta|alpha|staging|preprod|preview|nightly|canary|internal|qa|uat|local|tinted|mono|monochrome|alt|alternate|watch|widget|clip|appclip|messages|imessage|stickers?|maskable|foreground|background|round)([/_.-]|\d|$)/i;
const DARK = /(^|[/_.-])dark([/_.-]|\d|$)/i;

/** Lower is better: the kind of icon first, then what speaks against this one, then how deep it sits. */
function rank(kind, path) {
  const words = path.replace(/([a-z])([A-Z])/g, "$1-$2"); // AppIconBeta reads as App-Icon-Beta
  const order = ["icon_composer", "xcode", "built", "android", "apple_touch", "manifest", "page", "favicon", "logo"];
  return order.indexOf(kind) * 10 + (ASIDE.test(words) ? 200 : 0) + (VARIANT.test(words) ? 35 : 0) + (DARK.test(words) ? 4 : 0) + Math.min(path.split("/").length, 9) / 10;
}

/** The picture of an .appiconset to use: the largest one without an appearance (dark, tinted). */
function appIconSetImage(root, dir) {
  const c = json(join(root, dir, "Contents.json"));
  let best = null;
  for (const i of c?.images ?? []) {
    if (!i?.filename || i.appearances?.length) continue;
    const size = parseFloat(i.size) * (parseFloat(i.scale) || 1) || 0;
    if (!best || size > best.size) best = { size, file: i.filename };
  }
  return best ? posix.join(dir, best.file) : null;
}

/** Icons a web manifest names, the largest first. A manifest's paths start at its folder, or at the site's root. */
function manifestIcons(root, path, known) {
  const m = json(join(root, path));
  if (!m || !Array.isArray(m.icons)) return [];
  const dir = posix.dirname(path);
  return m.icons
    .filter((i) => typeof i?.src === "string" && !/^(https?:|data:)/i.test(i.src) && i.purpose !== "maskable" && i.purpose !== "monochrome")
    .sort((a, b) => (parseInt(b.sizes) || 0) - (parseInt(a.sizes) || 0))
    .map((i) => i.src.replace(/[?#].*$/, ""))
    .map((src) => [posix.normalize(posix.join(dir, src)), posix.normalize(posix.join("public", src))].find((p) => known.has(p)))
    .filter(Boolean);
}

/** Icons a page's <link rel="icon"> names. */
function pageIcons(root, path, known) {
  let html = "";
  try {
    html = readFileSync(join(root, path), "utf8").slice(0, 200_000);
  } catch {}
  const dir = posix.dirname(path);
  const found = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*\brel\s*=\s*["'][^"']*icon[^"']*["'][^>]*>/gi)) {
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.replace(/[?#].*$/, "").replace(/^%PUBLIC_URL%/, "");
    if (!href || /^(https?:|data:)/i.test(href) || /mask-icon/i.test(tag)) continue;
    const p = [posix.join(dir, href), posix.join(dir, "public", href), posix.join("public", href)].map((x) => posix.normalize(x)).find((x) => known.has(x));
    if (p) found.push(p);
  }
  return found;
}

/** Every icon in the folder: [{path, kind, source, label}], best first. Exported for the tests. */
export function candidates(root, list) {
  const known = new Set(list);
  const found = new Map();
  const add = (kind, path, source, label) => {
    const r = path ? rank(kind, path) : Infinity;
    if (path && r < (found.get(path)?.rank ?? Infinity)) found.set(path, { path, kind, source, label, rank: r });
  };
  for (const p of list) {
    const name = basename(p);
    const iconDir = /^(.*\.icon)\/icon\.json$/.exec(p);
    if (iconDir) add("icon_composer", iconDir[1], "app_icon", "App icon");
    const set = /^(.*\.appiconset)\/Contents\.json$/.exec(p);
    if (set) add("xcode", appIconSetImage(root, set[1]), "app_icon", "App icon");
    if (/(^|\/)ic_launcher-playstore\.png$/.test(p) || /(^|\/)mipmap-xxxhdpi\/ic_launcher\.(png|webp)$/.test(p)) add("android", p, "app_icon", "Android app icon");
    if (/(^|\/)src-tauri\/icons\/icon\.(png|icns)$/.test(p) || /(^|\/)(build|resources|electron)\/icon\.(png|icns)$/.test(p) || /\.icns$/i.test(p)) add("built", p, "app_icon", "App icon");
    if (/(^|\/)app(\.config)?\.json$/.test(p)) {
      const c = json(join(root, p));
      const icon = c?.expo?.icon ?? c?.expo?.ios?.icon;
      if (typeof icon === "string") add("built", [posix.normalize(posix.join(posix.dirname(p), icon))].find((x) => known.has(x)), "app_icon", "App icon");
    }
    if (/(^|\/)(manifest\.json|[\w.-]*\.webmanifest)$/.test(p)) for (const i of manifestIcons(root, p, known)) add("manifest", i, "favicon", "Web app icon");
    if (/(^|\/)index\.html$/.test(p) && !ASIDE.test(p)) for (const i of pageIcons(root, p, known)) add("page", i, "favicon", "Website icon");
    if (/^apple-(touch-)?icon[\w.-]*\.(png|jpe?g)$/i.test(name) || /^icon-apple[\w.-]*\.png$/i.test(name)) add("apple_touch", p, "favicon", "Website icon");
    // Next.js's app/icon.png and the like, then favicons wherever they're kept.
    else if (/(^|\/)app\/icon\d*\.(png|svg|ico|jpe?g)$/.test(p)) add("page", p, "favicon", "Website icon");
    else if (/^(favicon|icon|app[-_]?icon)[\w.-]*\.(png|svg|ico|webp)$/i.test(name) && /(^|\/)(public|static|assets?|images?|img|icons?|favicons?|web|www|site|src|app)\//i.test(`/${p}`)) add("favicon", p, "favicon", "Favicon");
    else if (/^favicon\.(png|svg|ico)$/i.test(name)) add("favicon", p, "favicon", "Favicon");
    else if (/^(logo|brand|mark|logomark|brandmark)([-_.](icon|mark|square|light|color))?\.(png|svg|webp|jpe?g)$/i.test(name)) add("logo", p, "logo", "Logo");
  }
  return [...found.values()].sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path));
}

// ───────────────────────────── drawing ─────────────────────────────

let ictoolPath;
async function ictool() {
  if (ictoolPath !== undefined) return ictoolPath;
  const dev = await out("xcode-select", ["-p"]).then((s) => s.trim(), () => "");
  const p = dev ? resolve(dev, "../Applications/Icon Composer.app/Contents/Executables/ictool") : "";
  return (ictoolPath = p && existsSync(p) ? p : null);
}

const isPng = (b) => b.length > 24 && b.readUInt32BE(0) === 0x89504e47;

/** A picture (any kind macOS reads, or an Icon Composer .icon) as a PNG of at most SIZE points a side; null when it can't be. */
export async function iconPng(file) {
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), "prtl-icon-"));
    const png = join(dir, "icon.png");
    if (extname(file) === ".icon") {
      const tool = await ictool();
      if (!tool) return null;
      await out(tool, [file, "--export-image", "--output-file", png, "--platform", "iOS", "--rendition", "Default", "--width", String(SIZE), "--height", String(SIZE), "--scale", "1"]);
    } else {
      const s = statSync(file);
      if (!s.isFile() || s.size > MAX_SOURCE_BYTES) return null;
      // A Mac app icon keeps about a tenth of its square clear on every side: cut that off, so it fills a tile like the rest.
      const mac = extname(file).toLowerCase() === ".icns";
      await out("sips", ["-s", "format", "png", "-Z", String(mac ? Math.round(SIZE / MAC_ICON_FILLS) : SIZE), file, "--out", png]);
      if (mac) await out("sips", ["-c", String(SIZE), String(SIZE), png]);
    }
    const bytes = readFileSync(png);
    if (!isPng(bytes)) return null;
    const [w, h] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    // A wordmark isn't an icon: it would be a sliver in a square tile.
    return w && h && Math.max(w, h) / Math.min(w, h) <= 1.35 ? bytes : null;
  } catch {
    return null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

// ───────────────────────────── the project's website ─────────────────────────────

async function homepage(root) {
  const own = json(join(root, "package.json"))?.homepage;
  const repo = typeof own === "string" && own ? own : await out("gh", ["repo", "view", "--json", "homepageUrl", "-q", ".homepageUrl"], { cwd: root }).then((s) => s.trim(), () => "");
  // A repo or a package page has its host's icon, not the project's.
  return /^https:\/\/[^/]+/.test(repo) && !/^https:\/\/(www\.)?(github\.com|gitlab\.com|npmjs\.com|bitbucket\.org)(\/|$)/.test(repo) ? repo : null;
}

async function get(url) {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(10_000), headers: { "user-agent": "Mozilla/5.0 (Macintosh) Prtl" } });
  if (!res.ok || !res.url.startsWith("https:")) throw new Error(`HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > 5_000_000) throw new Error("too big");
  return { bytes, url: res.url };
}

async function siteIcon(site) {
  let dir;
  try {
    const page = await get(site);
    const html = page.bytes.toString("utf8");
    const links = [...html.matchAll(/<link\b[^>]*\brel\s*=\s*["'][^"']*icon[^"']*["'][^>]*>/gi)]
      .map(([t]) => ({ href: /\bhref\s*=\s*["']([^"']+)["']/i.exec(t)?.[1]?.replace(/&amp;/g, "&"), touch: /apple-touch-icon/i.test(t), size: parseInt(/\bsizes\s*=\s*["']?(\d+)/i.exec(t)?.[1]) || 0, mask: /mask-icon/i.test(t) }))
      .filter((l) => l.href && !l.mask && !l.href.startsWith("data:"))
      .sort((a, b) => Number(b.touch) - Number(a.touch) || b.size - a.size)
      .map((l) => new URL(l.href, page.url).toString());
    dir = mkdtempSync(join(tmpdir(), "prtl-site-"));
    for (const u of [...links.slice(0, 4), new URL("/apple-touch-icon.png", page.url).toString(), new URL("/favicon.ico", page.url).toString()]) {
      try {
        const f = join(dir, `icon${extname(new URL(u).pathname) || ".png"}`);
        writeFileSync(f, (await get(u)).bytes);
        const png = await iconPng(f);
        if (png) return { bytes: png, label: `From ${new URL(page.url).hostname.replace(/^www\./, "")}` };
      } catch {}
    }
  } catch {
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  return null;
}

// ───────────────────────────── what the agent sends ─────────────────────────────

/**
 * The project's icons: {sig, items: [{data, source, label}]}, best first and each picture once. `sig` says what they
 * were made from; when it's the one Prtl already has (`known`), nothing is drawn and null comes back.
 */
export async function projectIcons(root, known) {
  let list = [];
  try {
    list = await files(root);
  } catch {
    return null; // not a git repository, or macOS hasn't allowed the folder yet: leave what Prtl has
  }
  const found = candidates(root, list).slice(0, MAX_ICONS * 3);
  const site = found.length ? null : await homepage(root);
  const stamp = (p) => {
    try {
      const f = p.endsWith(".icon") ? join(root, p, "icon.json") : join(root, p);
      const s = statSync(f);
      return `${p}:${s.size}:${Math.round(s.mtimeMs)}`;
    } catch {
      return p;
    }
  };
  const sig = createHash("sha256").update(`v2\n${found.map((c) => stamp(c.path)).join("\n")}\n${site ?? ""}`).digest("hex").slice(0, 32);
  if (sig === known) return null;
  const items = [];
  const seen = new Set();
  const take = (bytes, source, label) => {
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (seen.has(hash)) return;
    seen.add(hash);
    items.push({ data: bytes.toString("base64"), source, label });
  };
  for (const c of found) {
    if (items.length >= MAX_ICONS) break;
    const png = await iconPng(join(root, c.path));
    if (png) take(png, c.source, c.label);
  }
  if (site) {
    const i = await siteIcon(site);
    if (i) take(i.bytes, "website", i.label);
  }
  return { sig, items };
}

// node plugin/lib/project-icons.mjs <folder> [out folder]: what Prtl would show for a project.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const root = resolve(process.argv[2] ?? ".");
  for (const c of candidates(root, await files(root)).slice(0, 12)) console.log(c.rank.toFixed(1).padStart(6), c.source.padEnd(9), c.path);
  const icons = await projectIcons(root);
  console.log(`${icons?.items.length ?? 0} icons`, icons?.items.map((i) => `${i.label} ${Math.round((i.data.length * 0.75) / 1000)} KB`));
  if (process.argv[3]) icons?.items.forEach((i, n) => writeFileSync(join(process.argv[3], `${basename(root)}-${n}.png`), Buffer.from(i.data, "base64")));
}
