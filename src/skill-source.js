'use strict';

/**
 * Ambil isi SKILL.md dari sebuah link.
 *
 * Didukung:
 * - GitHub repo : https://github.com/<owner>/<repo> [--skill <nama>]
 *                 (termasuk /tree/<ref>/<folder>)
 * - Raw markdown: https://.../SKILL.md
 *
 * Tidak mengeksekusi kode apa pun dari link; hanya mengunduh teks.
 */

const MAX_BYTES = 200 * 1024;
const TIMEOUT_MS = 20000;

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || '').trim());
}

async function fetchText(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      'user-agent': 'wa-muse-bridge',
      accept: 'text/plain, application/json;q=0.9, */*;q=0.5',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} dari ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) {
    throw new Error(`isi terlalu besar (> ${Math.floor(MAX_BYTES / 1024)} KB)`);
  }
  return buf.toString('utf8');
}

/** Pecah URL GitHub menjadi {owner, repo, ref, sub} atau null. */
function parseGithubUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (!/(^|\.)github\.com$/i.test(u.hostname)) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  const owner = parts[0];
  const repo = (parts[1] || '').replace(/\.git$/i, '');
  if (!owner || !repo) return null;
  let ref = '';
  let sub = '';
  if (parts[2] === 'tree' && parts[3]) {
    ref = parts[3];
    sub = parts.slice(4).join('/');
  }
  return { owner, repo, ref, sub };
}

/**
 * Pilih satu path SKILL.md dari daftar.
 * hint = nama skill (mis. "web-design-guidelines"); bila ada beberapa
 * kandidat tanpa hint, lempar error berisi nama-namanya.
 */
function pickSkillPath(paths, hint = '') {
  let list = (paths || []).filter((p) => /(^|\/)SKILL\.md$/i.test(p));
  const h = String(hint || '').trim().toLowerCase();
  if (h) {
    const match = list.filter((p) => {
      const dirs = p.toLowerCase().split('/').slice(0, -1);
      return (
        dirs.includes(h) ||
        dirs.join('/').endsWith('/' + h) ||
        dirs.join('/') === h
      );
    });
    if (match.length) list = match;
    else if (list.length) {
      throw new Error(`skill "${hint}" tidak ditemukan di repo`);
    }
  }
  if (!list.length) throw new Error('tidak ada SKILL.md di repo');
  if (list.length > 1) {
    const names = list
      .slice(0, 10)
      .map((p) => p.split('/').slice(-2, -1)[0])
      .join(', ');
    throw new Error(`ada beberapa skill, sebutkan namanya: ${names}`);
  }
  return list[0];
}

/** Baca "name:" dari frontmatter SKILL.md. */
function skillNameFromContent(content) {
  const fm = String(content || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return '';
  const m = fm[1].match(/^name:\s*(.+)$/m);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
}

async function fetchGithubSkill(url, hint) {
  const gh = parseGithubUrl(url);
  const base = `https://api.github.com/repos/${gh.owner}/${gh.repo}`;
  let ref = gh.ref;
  if (!ref) {
    const meta = JSON.parse(await fetchText(base));
    ref = meta.default_branch || 'main';
  }
  const tree = JSON.parse(
    await fetchText(`${base}/git/trees/${encodeURIComponent(ref)}?recursive=1`),
  );
  let paths = (tree.tree || [])
    .filter((e) => e.type === 'blob' && /(^|\/)SKILL\.md$/i.test(e.path))
    .map((e) => e.path);
  if (gh.sub) {
    const prefix = gh.sub.replace(/\/$/, '') + '/';
    const scoped = paths.filter(
      (p) => p.startsWith(prefix) || p.includes('/' + gh.sub + '/'),
    );
    if (scoped.length) paths = scoped;
  }
  const chosen = pickSkillPath(paths, hint);
  const content = await fetchText(
    `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${ref}/${chosen}`,
  );
  return {
    content,
    name: chosen.split('/').slice(-2, -1)[0] || gh.repo,
    path: chosen,
  };
}

/** Ambil SKILL.md dari link. Mengembalikan {content, name, path?}. */
async function fetchSkillFromUrl(rawUrl, hint = '') {
  const url = String(rawUrl || '').trim();
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('gunakan link https');
  if (parseGithubUrl(url)) return fetchGithubSkill(url, hint);
  const content = await fetchText(url);
  if (/^\s*(<!doctype html|<html)/i.test(content)) {
    throw new Error('link itu halaman HTML, bukan SKILL.md mentah');
  }
  return { content, name: hint || '' };
}

module.exports = {
  fetchSkillFromUrl,
  parseGithubUrl,
  pickSkillPath,
  skillNameFromContent,
  isHttpUrl,
};
