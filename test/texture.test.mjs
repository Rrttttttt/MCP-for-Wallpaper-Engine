import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../dist/engine.js';
import { Projects, validate } from '../dist/projects.js';
import { readTree } from '../dist/files.js';
import { checkSceneTexture, requireCompiledTexture } from '../dist/texture.js';

const template = fileURLToPath(new URL('../templates/scene-orbit/', import.meta.url));
const texturePath = 'materials/mcp_orb.tex';
const official = await fs.readFile(path.join(template, texturePath));
const expected = { width: 256, height: 256 };

function ints(...values) {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => data.writeInt32LE(value, i * 4));
  return data;
}

test('official PNG texture rejects truncated fields, high-bit marker changes and a one-bit PNG checksum error', () => {
  requireCompiledTexture(official, expected);
  for (const end of [0, 8, 9, 17, 18, 45, 55, 70, 90, 110, official.length - 1]) {
    assert.equal(checkSceneTexture(official.subarray(0, end)).status, 'invalid', 'length ' + end);
  }
  for (const index of [0, 9, 46]) {
    const changed = Buffer.from(official);
    changed[index] ^= 0x80;
    assert.equal(checkSceneTexture(changed).status, 'invalid', 'magic at ' + index);
  }
  const changed = Buffer.from(official);
  changed[changed.length - 1] ^= 1; // PNG IEND CRC
  assert.match(checkSceneTexture(changed).reason, /checksum/i);
  assert.throws(() => requireCompiledTexture(changed, expected), { code: 'INVALID_TEXTURE' });
});

test('new TEX layout stays visible as an import warning and cannot pass strict compiler verification', async () => {
  const newer = Buffer.from(official);
  newer.write('TEXB0005', 46);
  assert.equal(checkSceneTexture(newer).status, 'unsupported');
  assert.throws(() => requireCompiledTexture(newer, expected), { code: 'INVALID_TEXTURE' });
  const files = await readTree(template);
  files.set(texturePath, newer);
  const report = validate(files);
  assert.ok(report.valid, report.errors.join('\n'));
  assert.ok(report.warnings.some(w => w.includes('Unverified compiled texture') && w.includes(texturePath)));
  assert.equal(report.engineVerification, 'unverified');
});

test('a material path reused as a texture still gets texture validation', async () => {
  const files = await readTree(template);
  files.set('models/mcp_orb.json', Buffer.from(JSON.stringify({ material: texturePath })));
  files.set(texturePath, files.get('materials/mcp_orb.json'));
  const report = validate(files);
  assert.equal(report.valid, false);
  assert.ok(report.errors.some(error => error.includes('Invalid compiled texture ' + texturePath)));
});

test('strict compile compares the embedded PNG dimensions against the requested image', () => {
  const mismatch = Buffer.from(official);
  for (const widthOffset of [26, 34, 71]) mismatch.writeInt32LE(257, widthOffset);
  assert.equal(checkSceneTexture(mismatch).status, 'checked');
  assert.throws(() => requireCompiledTexture(mismatch, { width: 257, height: 256 }), { code: 'INVALID_TEXTURE' });
});

test('legacy B1/B2/B3 raw RGBA mips use the record shape for their own version', () => {
  for (const version of [1, 2, 3]) {
    const bytes = Buffer.concat([
      Buffer.from('TEXV0005\0TEXI0001\0'), ints(0, 0, 1, 1, 1, 1, 0),
      Buffer.from('TEXB000' + version + '\0'), ints(1), version === 3 ? ints(-1) : ints(),
      ints(1, 1, 1), version >= 2 ? ints(0, 0) : ints(), ints(4), Buffer.from([11, 12, 13, 255])
    ]);
    assert.deepEqual(checkSceneTexture(bytes), { status: 'checked' });
    assert.equal(checkSceneTexture(bytes.subarray(0, -1)).status, 'invalid');
    bytes.writeInt32LE(2, 34); // The logical image claims two pixels, but the raw mip stores one.
    assert.throws(() => requireCompiledTexture(bytes, { width: 2, height: 1 }), { code: 'INVALID_TEXTURE' });
  }
});

test('B4 volume and animation tables reject missing records and impossible frame counts', () => {
  const header = Buffer.concat([
    Buffer.from('TEXV0005\0TEXI0001\0'), ints(0, 0x44, 1, 1, 1, 1, 2, 0),
    Buffer.from('TEXB0004\0'), ints(1, -1, 0, 1, 1, 1, 2, 0, 0, 8), Buffer.alloc(8),
    Buffer.from('TEXS0003\0')
  ]);
  // One frame, 1x1 sprite dimensions, followed by one 32-byte frame record.
  const volume = Buffer.concat([header, ints(1, 1, 1), Buffer.alloc(32)]);
  assert.deepEqual(checkSceneTexture(volume), { status: 'checked' });
  assert.throws(() => requireCompiledTexture(volume, { width: 1, height: 1 }), { code: 'INVALID_TEXTURE' });
  for (const tail of [ints(), ints(1, 1), ints(0, 1, 1), ints(-1, 1, 1), ints(0x7fffffff, 1, 1)]) {
    assert.equal(checkSceneTexture(Buffer.concat([header, tail])).status, 'invalid');
  }
  assert.equal(checkSceneTexture(volume.subarray(0, -1)).status, 'invalid');
});

test('B4 compressed RGBA checks LZ4 block contents even when byte counts agree', () => {
  const prefix = Buffer.concat([
    Buffer.from('TEXV0005\0TEXI0001\0'), ints(0, 0, 1, 1, 1, 1, 0),
    Buffer.from('TEXB0004\0'), ints(1, -1, 0, 1, 1, 1, 1, 4, 5)
  ]);
  const size = { width: 1, height: 1 };
  requireCompiledTexture(Buffer.concat([prefix, Buffer.from([0x40, 1, 2, 3, 4])]), size);
  // Five literal bytes declared, four present. The TEX stored/decoded sizes stay unchanged.
  const broken = Buffer.concat([prefix, Buffer.from([0x50, 1, 2, 3, 4])]);
  assert.equal(checkSceneTexture(broken).status, 'invalid');
  assert.throws(() => requireCompiledTexture(broken, size), { code: 'INVALID_TEXTURE' });
});

test('damaged project texture blocks copy, edit, stage and preview until checkpoint repair', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'we-texture-'));
  const config = { workspace, projectRoots: [], timeoutMs: 1000 };
  const projects = new Projects(config);
  await projects.init();
  t.after(async () => {
    await projects.unlock();
    assert.equal(path.dirname(workspace), path.resolve(os.tmpdir()));
    assert.ok(path.basename(workspace).startsWith('we-texture-'));
    await fs.rm(workspace, { recursive: true, force: true });
  });
  const scene = await projects.create('scene', 'Texture', {}, undefined, 'scene-orbit');
  const id = scene.projectId;
  const saved = await projects.apply(id, scene.revision, [{ path: 'notes.txt', content: 'working' }]);
  await fs.writeFile(path.join(scene.path, texturePath), official.subarray(0, -1));
  const damaged = await projects.inspect(id);
  assert.equal(damaged.validation.valid, false);
  const rejected = { code: 'VALIDATION_FAILED' };
  await assert.rejects(projects.create('copy', 'Copy', {}, id), rejected);
  await assert.rejects(projects.apply(id, damaged.revision, [{ path: 'notes.txt', content: 'lost' }]), rejected);
  await assert.rejects(projects.publish(id, 'new'), rejected);
  await assert.rejects(new Engine(config, projects).open(id, 320, 240), rejected);
  assert.equal((await projects.inspect(id)).revision, damaged.revision);
  for (const dir of ['projects/copy', 'publish', 'previews']) {
    await assert.rejects(fs.access(path.join(workspace, dir)), { code: 'ENOENT' });
  }
  const restored = await projects.restore(id, saved.checkpointId, damaged.revision);
  assert.equal(restored.revision, scene.revision);
  assert.deepEqual(await fs.readFile(path.join(scene.path, texturePath)), official);
  assert.equal((await projects.publish(id, 'new')).validation.valid, true);
});
