'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseGithubUrl,
  pickSkillPath,
  skillNameFromContent,
  isHttpUrl,
} = require('../src/skill-source');

test('parseGithubUrl membaca repo, ref, dan subfolder', () => {
  assert.deepEqual(parseGithubUrl('https://github.com/vercel-labs/agent-skills'), {
    owner: 'vercel-labs',
    repo: 'agent-skills',
    ref: '',
    sub: '',
  });
  assert.deepEqual(
    parseGithubUrl('https://github.com/vercel-labs/agent-skills.git'),
    { owner: 'vercel-labs', repo: 'agent-skills', ref: '', sub: '' },
  );
  assert.deepEqual(
    parseGithubUrl('https://github.com/o/r/tree/dev/skills/web-design'),
    { owner: 'o', repo: 'r', ref: 'dev', sub: 'skills/web-design' },
  );
  assert.equal(parseGithubUrl('https://example.com/o/r'), null);
  assert.equal(parseGithubUrl('bukan url'), null);
});

test('pickSkillPath memilih skill sesuai nama', () => {
  const paths = [
    'skills/alpha/SKILL.md',
    'skills/web-design-guidelines/SKILL.md',
  ];
  assert.equal(
    pickSkillPath(paths, 'web-design-guidelines'),
    'skills/web-design-guidelines/SKILL.md',
  );
  assert.equal(pickSkillPath(paths, 'alpha'), 'skills/alpha/SKILL.md');
  assert.throws(() => pickSkillPath(paths, ''), /beberapa skill/);
  assert.throws(() => pickSkillPath(paths, 'tidakada'), /tidak ditemukan/);
  assert.throws(() => pickSkillPath([], ''), /tidak ada SKILL/);
});

test('skillNameFromContent membaca frontmatter name', () => {
  assert.equal(
    skillNameFromContent('---\nname: web-design-guidelines\ndescription: x\n---\n# Isi'),
    'web-design-guidelines',
  );
  assert.equal(
    skillNameFromContent('---\r\nname: "foo"\r\n---\r\n'),
    'foo',
  );
  assert.equal(skillNameFromContent('# tanpa frontmatter'), '');
  assert.equal(skillNameFromContent(''), '');
});

test('isHttpUrl hanya menerima http/https', () => {
  assert.equal(isHttpUrl('https://github.com/a/b'), true);
  assert.equal(isHttpUrl('http://example.com/x.md'), true);
  assert.equal(isHttpUrl('/skill pasang'), false);
  assert.equal(isHttpUrl(''), false);
});
