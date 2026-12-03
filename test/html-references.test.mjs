import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../dist/engine.js';
import { Projects, validate } from '../dist/projects.js';

function webDocument(file, html) {
  return new Map([
    ['project.json', Buffer.from(JSON.stringify({ type: 'web', title: 'Reference test', file }))],
    [file, Buffer.from(html)]
  ]);
}

test('HTML comments, scripts, custom attributes and inert template content do not load image assets', () => {
  const files = webDocument('index.html', [
    '<!-- <img src="draft.svg"> -->',
    '<script>const example = \'<img src="sample.svg">\';</script>',
    '<img data-src="lazy.svg">',
    '<input type=text src=unused.jpg><link rel=canonical href="gallery/">',
    '<iframe srcdoc="empty" src=unused.html></iframe>',
    '<template><img src="template.svg"></template>'
  ].join('\n'));
  const report = validate(files);
  assert.equal(report.valid, true, report.errors.join('\n'));
});

test('HTML asset paths resolve decoded attributes relative to the containing HTM file', () => {
  const files = webDocument('pages/gallery.HTM',
    '<IMG SRC=../images/day&amp;night.svg?v=2#icon> <img src="../images/blue%20sky.svg">');
  files.set('images/day&night.svg', Buffer.from('<svg/>'));
  files.set('images/blue sky.svg', Buffer.from('<svg/>'));
  const valid = validate(files);
  assert.equal(valid.valid, true, valid.errors.join('\n'));

  files.delete('images/day&night.svg');
  const missing = validate(files);
  assert.equal(missing.valid, false);
  assert.match(missing.errors.join('\n'), /day&night\.svg/);
});

test('an unquoted HTML asset path cannot traverse beyond the project root', () => {
  const files = webDocument('pages/index.html', '<img src=../../outside.svg>');
  const report = validate(files);
  assert.equal(report.valid, false);
  assert.match(report.errors.join('\n'), /outside\.svg/);
});

test('images and classic scripts both resolve against the first effective HTML base', () => {
  const files = webDocument('pages/index.html',
    '<script src=init.js></script><base target="_self"><base href="../art/"><base href="ignored/"><img src=sky.jpg><script src=move.js></script>');
  files.set('pages/init.js', Buffer.from('void 0;'));
  files.set('art/sky.jpg', Buffer.alloc(1));
  files.set('art/move.js', Buffer.from('void 0;'));
  assert.equal(validate(files).valid, true);
  files.set('art/move.js', Buffer.from('export const speed = 1;'));
  assert.match(validate(files).errors.join('\n'), /JS_SYNTAX: art\/move\.js/);
  files.delete('art/sky.jpg');
  assert.match(validate(files).errors.join('\n'), /Missing dependency art\/sky\.jpg/);
});

test('external, embedded and same-document URLs need no local asset, and unsafe local paths fail closed', () => {
  const remote = webDocument('index.html', '<base href="https://example.invalid/art/"><img src=sky.jpg><script src=move.js></script>');
  const report = validate(remote);
  assert.equal(report.valid, true, report.errors.join('\n'));
  assert.match(report.warnings.join('\n'), /External/);
  const files = webDocument('pages/index.html', '<a href="#title">Title</a><img src="data:image/png;base64,AA==">');
  assert.equal(validate(files).valid, true);
  files.set('pages/index.html', Buffer.from('<base href="data:text/plain,ignored"><img src=missing.jpg>'));
  assert.match(validate(files).errors.join('\n'), /Missing dependency pages\/missing\.jpg/);
  files.set('pages/index.html', Buffer.from(
    ['/root.jpg', '%2froot.jpg', '//host/img.jpg', 'file:///C:/img.jpg', 'bad%XX.jpg'].map(src => '<img src="'+src+'">').join('')));
  assert.equal(validate(files).errors.filter(error => error.includes('Unsafe dependency')).length, 5);
});

test('inline SVG uses href before xlink:href and checks referenced local images', () => {
  const files = webDocument('index.html', '<svg><image xlink:href="obsolete.svg" href="art.svg"/><use href="#mark"/></svg>');
  files.set('art.svg', Buffer.from('<svg/>'));
  assert.equal(validate(files).valid, true);
  files.set('index.html', Buffer.from('<svg><image xlink:href=missing.svg /><linearGradient href="palettes.svg#pink"/></svg>'));
  const missing = validate(files);
  assert.match(missing.errors.join('\n'), /Missing dependency missing\.svg/);
  assert.match(missing.errors.join('\n'), /Missing dependency palettes\.svg/);
  assert.equal(missing.javascript.status, 'passed');
});

test('project edits reject missing HTML assets before saving, previewing or staging them', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'we-mcp-html-'));
  const config = { workspace, projectRoots: [], timeoutMs: 1000 };
  const projects = new Projects(config);
  await projects.init();
  t.after(async () => {
    await projects.unlock();
    assert.equal(path.dirname(workspace), path.resolve(os.tmpdir()));
    assert.ok(path.basename(workspace).startsWith('we-mcp-html-'));
    await fs.rm(workspace, { recursive: true, force: true });
  });

  const project = await projects.create('gallery', 'Wallpaper gallery');
  const validHtml = '<!-- <img src="draft.svg"> -->\n<img src=sky.svg>';
  const saved = await projects.apply(project.projectId, project.revision, [
    { path: 'index.html', content: validHtml }, { path: 'sky.svg', content: '<svg/>' }
  ]);
  const staged = await projects.publish(project.projectId, 'new');
  assert.equal(await fs.readFile(path.join(staged.directory, 'index.html'), 'utf8'), validHtml);

  const invalidHtml = '<img src=absent.svg>';
  const invalidSource = { code: 'VALIDATION_FAILED' };
  await assert.rejects(projects.apply(project.projectId, saved.revision, [
    { path: 'index.html', content: invalidHtml }
  ]), invalidSource);
  assert.equal((await projects.inspect(project.projectId)).revision, saved.revision);

  // An external editor can introduce a missing dependency even when MCP refuses to save it.
  await fs.writeFile(path.join(project.path, 'index.html'), invalidHtml);
  const engine = new Engine(config, projects);
  await assert.rejects(engine.open(project.projectId, 320, 240), invalidSource);
  await assert.rejects(projects.publish(project.projectId, 'new'), invalidSource);
  await assert.rejects(projects.create('copy', 'Imported copy', {}, project.projectId), invalidSource);
});
