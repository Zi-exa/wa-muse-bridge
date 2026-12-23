'use strict';

const fs = require('fs');
const path = require('path');
const { config } = require('./config');

/** Baca semua skill project (.agents/skills/<id>/SKILL.md) beserta deskripsinya. */
function listSkills() {
  const dir = path.join(config.root, '.agents', 'skills');
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    let name = entry.name;
    let description = '';
    try {
      const text = fs.readFileSync(file, 'utf8');
      const fm = text.match(/^---\n([\s\S]*?)\n---/);
      if (fm) {
        const nameMatch = fm[1].match(/^name:\s*(.+)$/m);
        const descMatch = fm[1].match(/^description:\s*(.+)$/m);
        if (nameMatch) name = nameMatch[1].trim().replace(/^["']|["']$/g, '');
        if (descMatch) {
          description = descMatch[1].trim().replace(/^["']|["']$/g, '');
        }
      }
    } catch {
      // deskripsi dibiarkan kosong bila gagal dibaca
    }
    skills.push({ name, description, path: file });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/** Cari skill dari id direktori atau nama di frontmatter (case-insensitive). */
function findSkill(name) {
  const wanted = String(name || '').trim().toLowerCase();
  if (!wanted) return null;
  return (
    listSkills().find(
      (sk) =>
        sk.name.toLowerCase() === wanted ||
        path.basename(path.dirname(sk.path)).toLowerCase() === wanted,
    ) || null
  );
}

module.exports = { listSkills, findSkill };
