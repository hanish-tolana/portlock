// Quality check: finds mistakes that the unit tests cannot see.   node scripts/qc.mjs [--live]
// No dependencies. It checks that
//   - every script parses,
//   - every file the web app refers to exists (HTML, CSS, imports, workers, manifest),
//   - the offline list in sw.js matches the files the app really loads,
//   - version numbers agree, and the desktop build settings point at real files,
//   - links inside the README work, and no private paths or email addresses slipped in,
//   - every page is ready for search engines: title, description, address, structured data, sitemap.
// With --live it also checks the published site and the latest release downloads.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE = process.argv.includes('--live');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
// Folders that hold a web page: app/ (the app itself) and, in some projects, site/ (its website).
const WEBS = ['app', 'site'].filter((d) => fs.existsSync(path.join(ROOT, d, 'index.html')));
// The folder GitHub Pages publishes: site/ when there is one, otherwise app/.
const SITE = WEBS.includes('site') ? 'site' : WEBS[0];

const errors = [];
let checks = 0;
const fail = (msg) => errors.push(msg);
const ok = (cond, msg) => {
  checks += 1;
  if (!cond) fail(msg);
};
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const posix = (p) => p.split(path.sep).join('/');

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);
function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}
const files = walk('');

// 1. Every script parses.
for (const f of files.filter((x) => /\.(js|mjs|cjs)$/.test(x))) {
  const res = spawnSync(process.execPath, ['--check', f], { cwd: ROOT, encoding: 'utf8' });
  ok(res.status === 0, `${f}: does not parse\n${(res.stderr || '').split('\n').slice(0, 4).join('\n')}`);
}

// 2. Every JSON file is valid.
for (const f of files.filter((x) => /\.(json|webmanifest)$/.test(x))) {
  try {
    JSON.parse(read(f));
    checks += 1;
  } catch (e) {
    fail(`${f}: invalid JSON (${e.message})`);
  }
}

// 3. The web app only refers to files that exist.
// Not local: other sites, data: URIs, and #fragments (also written %23 inside inline SVG).
const isLocal = (ref) => ref && !/^([a-z][a-z0-9+.-]*:|\/\/|#|%23)/i.test(ref);
const clean = (ref) => ref.split('#')[0].split('?')[0];

function refsOf(rel) {
  const text = read(rel);
  const refs = [];
  const add = (re) => {
    for (const m of text.matchAll(re)) refs.push(m[1]);
  };
  if (rel.endsWith('.html')) {
    add(/\b(?:src|href|poster)\s*=\s*"([^"]+)"/g);
    for (const m of text.matchAll(/\bsrcset\s*=\s*"([^"]+)"/g)) for (const part of m[1].split(',')) refs.push(part.trim().split(/\s+/)[0]);
  } else if (rel.endsWith('.css')) {
    add(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g);
    add(/@import\s+['"]([^'"]+)['"]/g);
  } else if (/\.m?js$/.test(rel)) {
    add(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g);
    add(/\bimport\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g);
    add(/new\s+Worker\(\s*(?:new\s+URL\(\s*)?['"]([^'"]+)['"]/g);
    add(/importScripts\(\s*['"]([^'"]+)['"]/g);
    add(/serviceWorker\s*\.register\(\s*['"]([^'"]+)['"]/g);
  } else if (rel.endsWith('.webmanifest')) {
    const m = JSON.parse(text);
    for (const icon of m.icons || []) refs.push(icon.src);
    for (const s of m.screenshots || []) refs.push(s.src);
  }
  return refs.filter(isLocal).map(clean).filter(Boolean);
}

for (const WEB of WEBS) {
  const loaded = new Set(); // files this page loads, relative to its folder
  const seen = new Set();
  // Every page in the folder is a starting point (some apps have a second window).
  const queue = files.filter((x) => x.startsWith(`${WEB}/`) && x.endsWith('.html') && !x.slice(WEB.length + 1).includes('/'));
  while (queue.length) {
    const rel = queue.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    loaded.add(rel.slice(WEB.length + 1));
    if (!/\.(html|css|m?js|webmanifest)$/.test(rel)) continue;
    for (const ref of refsOf(rel)) {
      const target = posix(path.posix.normalize(path.posix.join(path.posix.dirname(rel), ref)));
      if (!target.startsWith(`${WEB}/`)) {
        fail(`${rel}: "${ref}" points outside the ${WEB}/ folder, so the published site cannot load it`);
        continue;
      }
      ok(exists(target), `${rel}: refers to "${ref}", which does not exist`);
      if (exists(target) && fs.statSync(path.join(ROOT, target)).isFile()) queue.push(target);
    }
  }

  // 4. The manifest is complete enough to install the app.
  const manifestRel = `${WEB}/manifest.webmanifest`;
  if (exists(manifestRel)) {
    const m = JSON.parse(read(manifestRel));
    ok(Boolean(m.name && m.start_url && m.display), `${manifestRel}: needs name, start_url and display`);
    ok((m.icons || []).some((i) => /512/.test(i.sizes || '')), `${manifestRel}: needs a 512px icon`);
  }

  // 5. The offline list in sw.js matches what the app loads.
  const swRel = `${WEB}/sw.js`;
  if (exists(swRel)) {
    const sw = read(swRel);
    const list = /=\s*\[([^\]]*)\]/.exec(sw);
    ok(Boolean(list), `${swRel}: could not find the list of files to keep offline`);
    if (list) {
      const cached = [...list[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1].replace(/^\.\//, '')).filter(Boolean);
      for (const c of cached) ok(exists(`${WEB}/${c}`), `${swRel}: keeps "${c}" offline, but that file does not exist (the offline copy would fail to install)`);
      const cachedSet = new Set(cached);
      for (const f of loaded) {
        if (f === 'sw.js' || /\.(mp4|webm|gif)$/.test(f)) continue; // large media is fetched on demand
        ok(cachedSet.has(f), `${swRel}: the app loads "${f}" but it is missing from the offline list, so it breaks without internet`);
      }
    }
    // A file on the offline list is useless if the worker refuses to answer requests for its folder.
    if (list) for (const m of sw.matchAll(/pathname\.includes\(\s*['"]\/?([\w-]+)\/['"]\s*\)\)?\s*return/g)) {
      const skipped = [...list[1].matchAll(/['"](?:\.\/)?([^'"]+)['"]/g)].map((x) => x[1]).filter((c) => c.startsWith(`${m[1]}/`));
      ok(skipped.length === 0, `${swRel}: keeps "${skipped[0]}" offline but never serves the ${m[1]}/ folder from the offline copy`);
    }
    ok(/\b(?:CACHE|VERSION)\s*=\s*['"][a-z0-9-]+-v[\d.]+(?:-[a-f0-9]+)?['"]/.test(sw), `${swRel}: needs a versioned cache name`);
  }
}

// 5b. sw.js was written from the files as they are now.
if (exists('scripts/offline.mjs')) {
  const r = spawnSync(process.execPath, ['scripts/offline.mjs', '--check'], { cwd: ROOT, encoding: 'utf8' });
  ok(r.status === 0, (r.stderr || 'scripts/offline.mjs failed').trim());
}

// 5c. Search engines: what they read must exist, be unique and agree with itself.
{
  const base = pkg.homepage?.replace(/\/?(#.*)?$/, '/') || '';
  const unesc = (t) => t.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const pages = files.filter((f) => f.startsWith(`${SITE}/`) && f.endsWith('.html'));
  const seen = { title: new Map(), description: new Map() };
  const addresses = new Set();
  for (const f of pages) {
    const html = read(f);
    const get = (re) => unesc(re.exec(html)?.[1] || '');
    const address = base + f.slice(SITE.length + 1).replace(/^index\.html$/, '');
    addresses.add(address);
    const title = get(/<title>([^<]*)<\/title>/);
    const description = get(/<meta\s+name="description"\s+content="([^"]*)"/);
    ok(title.length >= 25 && title.length <= 65, `${f}: the title has ${title.length} characters; search results show about 60`);
    ok(description.length >= 100 && description.length <= 170, `${f}: the description has ${description.length} characters; search results show 110 to 165`);
    for (const [k, v] of [['title', title], ['description', description]]) {
      ok(!seen[k].has(v), `${f}: same ${k} as ${seen[k].get(v)}`);
      seen[k].set(v, f);
    }
    ok(get(/<link rel="canonical" href="([^"]*)"/) === address, `${f}: the canonical address should be ${address}`);
    ok(get(/<meta property="og:url" content="([^"]*)"/) === address, `${f}: og:url should be ${address}`);
    ok(get(/<meta property="og:title" content="([^"]*)"/) === title, `${f}: og:title differs from the title`);
    ok(/<html lang="[a-z]/.test(html), `${f}: <html> needs a language`);
    ok(/<h1[\s>]/.test(html), `${f}: needs a main heading (h1)`);
    ok(!/<meta name="robots"[^>]*noindex/.test(html), `${f}: is hidden from search engines`);
    const image = get(/<meta property="og:image" content="([^"]*)"/);
    ok(image.startsWith(base) && exists(`${SITE}/${image.slice(base.length)}`), `${f}: the share picture ${image || '(none)'} does not exist`);
    for (const m of html.matchAll(/<img\b[^>]*>/g)) ok(/\balt="/.test(m[0]), `${f}: a picture has no alt text: ${m[0].slice(0, 80)}`);
    const data = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    ok(data.length > 0, `${f}: has no structured data`);
    for (const m of data) {
      let graph = [];
      try {
        graph = JSON.parse(m[1])['@graph'] || [];
      } catch (e) {
        fail(`${f}: structured data is not valid JSON (${e.message})`);
      }
      for (const g of graph) {
        if (g['@type'] === 'SoftwareApplication') ok(g.softwareVersion === pkg.version, `${f}: structured data says version ${g.softwareVersion}, package.json says ${pkg.version}`);
        // Search engines only accept questions that visitors can also see on the page.
        if (g['@type'] === 'FAQPage') for (const q of g.mainEntity) ok(unesc(html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').includes(q.name), `${f}: the question "${q.name}" is in the structured data but not on the page`);
      }
    }
  }
  if (base) {
    ok(exists(`${SITE}/sitemap.xml`) && exists(`${SITE}/robots.txt`), `${SITE}/ needs sitemap.xml and robots.txt`);
    const listed = exists(`${SITE}/sitemap.xml`) ? [...read(`${SITE}/sitemap.xml`).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]) : [];
    for (const a of addresses) ok(listed.includes(a), `sitemap.xml does not list ${a}`);
    for (const a of listed) ok(addresses.has(a), `sitemap.xml lists ${a}, which does not exist`);
  }
}

// 6. Versions agree.
if (exists('package-lock.json')) {
  const lock = JSON.parse(read('package-lock.json'));
  ok(lock.version === pkg.version && lock.packages?.['']?.version === pkg.version, `package-lock.json says ${lock.version}, package.json says ${pkg.version}`);
}
if (exists('src/version.js')) ok(read('src/version.js').includes(`'${pkg.version}'`) || read('src/version.js').includes(`"${pkg.version}"`), `src/version.js does not match package.json (${pkg.version})`);

// 7. Desktop build settings point at real files.
if (pkg.build) {
  ok(Boolean(pkg.main) && exists(pkg.main), `package.json "main" (${pkg.main}) does not exist`);
  for (const pattern of pkg.build.files || []) {
    const base = pattern.replace(/^!/, '').split('/*')[0];
    ok(exists(base), `package.json build.files lists "${pattern}", but ${base} does not exist`);
  }
  ok(exists('build/icon.png'), 'build/icon.png (the installer icon) is missing');
  ok(Object.keys(pkg.dependencies || {}).length === 0, 'package.json has runtime dependencies, but the installer does not package node_modules');
}
if (pkg.bin) for (const target of Object.values(typeof pkg.bin === 'string' ? { x: pkg.bin } : pkg.bin)) ok(exists(target), `package.json "bin" points at ${target}, which does not exist`);

// 8. Links and images inside Markdown files work.
for (const f of files.filter((x) => x.endsWith('.md'))) {
  const text = read(f);
  const refs = [...text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g), ...text.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  for (const ref of refs.filter(isLocal).map(clean).filter(Boolean)) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), ref));
    ok(exists(target), `${f}: links to "${ref}", which does not exist`);
  }
}

// 9. Nothing private slipped in: no home-folder paths, no personal email addresses.
const TEXT = /\.(js|mjs|cjs|json|md|html|css|yml|yaml|txt|webmanifest|py)$/;
const PRIVATE = [
  [/[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]+/, 'a Windows home-folder path'],
  [/\/(?:Users|home)\/(?!runner\b|you\b|me\b|name\b|user\b|username\b|example\b)[a-z0-9._-]{3,}\//i, 'a home-folder path'],
  [/[A-Za-z0-9._%+-]+@(?:gmail|outlook|hotmail|yahoo|icloud|proton|protonmail)\.[a-z.]+/i, 'a personal email address'],
];
for (const f of files.filter((x) => TEXT.test(x) && x !== 'package-lock.json' && !x.includes('/vendor/'))) {
  const text = read(f);
  for (const [re, what] of PRIVATE) {
    const m = re.exec(text);
    // Test files and docs may use made-up examples; those must use example.com or the names skipped above.
    ok(!m, `${f}: contains ${what} ("${m ? m[0] : ''}")`);
  }
}

// 10. With --live: the published site answers, and the latest release has its downloads.
if (LIVE) {
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || '';
  const repo = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(repoUrl);
  // Three tries, a few seconds apart, so one network hiccup is not reported as a broken site.
  const get = async (url, opts) => {
    let last = { ok: false, status: 'no answer', text: async () => '', json: async () => ({}) };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await new Promise((r) => setTimeout(r, 4000));
      try {
        last = await fetch(url, { ...opts, headers: { 'user-agent': 'qc-check', ...(opts?.headers || {}) } });
        if (last.ok || (last.status >= 400 && last.status < 500 && last.status !== 429)) return last;
      } catch (e) {
        last = { ok: false, status: e.message, text: async () => '', json: async () => ({}) };
      }
    }
    return last;
  };
  if (pkg.homepage && /^https:/.test(pkg.homepage)) {
    const res = await get(pkg.homepage);
    ok(res.ok, `the site ${pkg.homepage} answered ${res.status}`);
    if (res.ok && SITE) {
      const title = /<title>([^<]*)<\/title>/.exec(read(`${SITE}/index.html`))?.[1];
      ok(!title || (await res.text()).includes(`<title>${title}</title>`), `the site ${pkg.homepage} does not show this app's page`);
    }
    // Every page of the site, and the offline list of this very version.
    const list = SITE && exists(`${SITE}/sitemap.xml`) ? [...read(`${SITE}/sitemap.xml`).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]) : [];
    const answers = await Promise.all([...list, `${pkg.homepage.replace(/\/?$/, '/')}robots.txt`, `${pkg.homepage.replace(/\/?$/, '/')}media/share.jpg`].map(async (u) => [u, await get(u)]));
    for (const [u, r] of answers) ok(r.ok, `${u} answered ${r.status}`);
    if (exists(`${SITE}/sw.js`)) {
      const live = await get(`${pkg.homepage.replace(/\/?$/, '/')}sw.js`);
      ok((await live.text()).includes(/VERSION = '([^']+)'/.exec(read(`${SITE}/sw.js`))?.[1]), 'the published site is not this version yet');
    }
  }
  if (repo) {
    const headers = process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
    const res = await get(`https://api.github.com/repos/${repo[1]}/${repo[2]}/releases/latest`, { headers });
    ok(res.ok, `could not read the latest release (${res.status})`);
    if (res.ok) {
      const rel = await res.json();
      const names = (rel.assets || []).map((a) => a.name);
      ok(rel.tag_name === `v${pkg.version}`, `the latest release is ${rel.tag_name}, but package.json is at ${pkg.version}`);
      if (pkg.build) {
        ok(names.some((n) => n.endsWith('.exe')), `release ${rel.tag_name} has no Windows installer (.exe)`);
        ok(names.some((n) => n.endsWith('.dmg')), `release ${rel.tag_name} has no Mac installer (.dmg)`);
      } else {
        ok(names.length > 0, `release ${rel.tag_name} has no downloads attached`);
      }
      // Every download link in the README and the site must name a file the release really has.
      const linked = new Set();
      for (const f of ['README.md', ...WEBS.map((w) => `${w}/index.html`)]) {
        for (const m of read(f).matchAll(/releases\/latest\/download\/([^"')\s<]+)/g)) linked.add(decodeURIComponent(m[1]));
      }
      for (const n of linked) ok(names.includes(n), `a download link points at "${n}", but release ${rel.tag_name} has no such file`);
    }
  }
}

if (errors.length) {
  console.error(`QC failed: ${errors.length} problem${errors.length === 1 ? '' : 's'} (${checks} checks)\n`);
  for (const e of errors) console.error(`  x ${e}`);
  process.exitCode = 1;
} else {
  console.log(`QC passed: ${checks} checks${LIVE ? ', including the live site and release' : ''}`);
}
