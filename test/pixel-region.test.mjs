import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { PixelRegionAnalysis } from '../dist/pixel-region.js';

function png(width, height, pixels = []) {
  const data = Buffer.alloc(width * height * 3);
  for (const [x, y, rgb] of pixels) data.set(rgb, (y * width + x) * 3);
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

test('pixel statistics use only the requested region and return screenshot-space bounds', async () => {
  const frame = { width: 4, height: 3 };
  const region = { left: 1, top: 1, width: 3, height: 2 };
  const analysis = new PixelRegionAnalysis(region);
  const first = await analysis.measure(await png(4, 3, [[0, 1, [255, 255, 255]]]), frame);
  assert.equal(first.status, 'measured');
  assert.deepEqual(first.region, region);
  assert.deepEqual(first.meanRgb, [0, 0, 0]);
  assert.equal(first.difference, null);

  const next = await png(4, 3, [[3, 1, [36, 0, 0]], [2, 2, [0, 72, 0]]]);
  const changed = await analysis.measure(next, frame);
  assert.deepEqual(changed.meanRgb, [6, 12, 0]);
  assert.equal(changed.difference.changedPixels, 2);
  assert.equal(changed.difference.meanAbsoluteRgb, 6);
  assert.deepEqual(changed.difference.bounds, { left: 2, top: 1, width: 2, height: 2 });

  const stable = await analysis.measure(next, frame);
  assert.equal(stable.difference.changedPixels, 0);
  assert.equal(stable.difference.meanAbsoluteRgb, 0);
  assert.equal(stable.difference.bounds, null);

  const oneLess = await png(4, 3, [[3, 1, [36, 0, 0]], [2, 2, [0, 71, 0]]]);
  const last = await analysis.measure(oneLess, frame);
  assert.equal(last.difference.changedPixels, 1);
  assert.equal(last.difference.meanAbsoluteRgb, 1 / 18);
  assert.deepEqual(last.difference.bounds, { left: 2, top: 2, width: 1, height: 1 });
});

test('pixel statistics composite transparent and translucent pixels over black', async () => {
  const region = { left: 0, top: 0, width: 2, height: 1 };
  const encode = hiddenRgb => sharp(Buffer.from([...hiddenRgb, 0, 0, 255, 0, 128]), {
    raw: { width: 2, height: 1, channels: 4 }
  }).png().toBuffer();
  const analysis = new PixelRegionAnalysis(region);
  const first = await analysis.measure(await encode([255, 0, 0]), region);
  assert.deepEqual(first.meanRgb, [0, 64, 0]);
  const next = await analysis.measure(await encode([0, 0, 255]), region);
  assert.equal(next.difference.changedPixels, 0);
});

test('a resized frame, changed DPI or failed sample breaks the comparison chain', async () => {
  const region = { left: 1, top: 0, width: 1, height: 1 };
  const analysis = new PixelRegionAnalysis(region);
  const small = await png(2, 1);
  const large = await png(3, 1, [[1, 0, [255, 255, 255]]]);
  const smallSize = { width: 2, height: 1 };
  const largeSize = { width: 3, height: 1 };
  assert.equal((await analysis.measure(small, smallSize, 96)).difference, null);
  assert.equal((await analysis.measure(large, largeSize, 96)).difference, null);
  assert.equal((await analysis.measure(large, largeSize, 120)).difference, null);
  assert.equal((await analysis.measure(large, largeSize, 120)).difference.changedPixels, 0);

  await assert.rejects(async () => analysis.measure(Buffer.from('broken PNG'), largeSize, 120));
  assert.equal((await analysis.measure(large, largeSize, 120)).difference, null);
  await assert.rejects(async () => analysis.measure(await png(1, 1), { width: 1, height: 1 }, 120));
  assert.equal((await analysis.measure(large, largeSize, 120)).difference, null);
});

test('pixel analysis accepts the full 1080p area and rejects oversized or invalid rectangles', async () => {
  const size = { width: 1921, height: 1080 };
  const source = await sharp({ create: { ...size, channels: 3, background: '#123456' } }).png().toBuffer();
  const region = { left: 1, top: 0, width: 1920, height: 1080 };
  const maximum = await new PixelRegionAnalysis(region).measure(source, size);
  assert.deepEqual(maximum.meanRgb, [18, 52, 86]);
  for (const invalid of [
    { ...region, left: 0, width: 1921 },
    { ...region, left: 2 },
    { ...region, top: 1 },
    { ...region, left: -1 },
    { ...region, width: 0 },
    { ...region, height: 1.5 }
  ]) {
    await assert.rejects(async () => new PixelRegionAnalysis(invalid).measure(source, size),
      'Expected invalid rectangle to fail: ' + JSON.stringify(invalid));
  }
});
