import { crc32 } from 'node:zlib';
import { Fault } from './files.js';

type Size = { width: number; height: number };
type TextureCheck = { status: 'checked' } | { status: 'invalid' | 'unsupported'; reason: string };

function invalid(reason: string): never {
  throw new Fault('INVALID_TEXTURE', reason);
}

// Check the embedded PNG as stored, without allocating decoded pixels.
function checkPng(png: Buffer, expected?: Size) {
  if (png.length < 8 || png.readBigUInt64BE(0) !== 0x89504e470d0a1a0an) invalid('Invalid embedded PNG signature.');
  let hasData = false;
  for (let pos = 8; pos + 12 <= png.length;) {
    const length = png.readUInt32BE(pos), end = pos + length + 12;
    if (end > png.length) invalid('Truncated embedded PNG chunk.');
    const type = png.toString('latin1', pos + 4, pos + 8);
    if (pos === 8) {
      if (type !== 'IHDR' || length !== 13) invalid('Missing embedded PNG image header.');
      const width = png.readUInt32BE(pos + 8), height = png.readUInt32BE(pos + 12);
      if (!width || !height || (expected && (width !== expected.width || height !== expected.height))) invalid('Invalid embedded PNG dimensions.');
    }
    if (crc32(png.subarray(pos + 4, end - 4)) !== png.readUInt32BE(end - 4)) invalid('Embedded PNG checksum mismatch.');
    if (type === 'IDAT' && length > 0) hasData = true;
    if (type === 'IEND') {
      if (!hasData || length !== 0 || end !== png.length) invalid('Invalid embedded PNG ending.');
      return;
    }
    pos = end;
  }
  invalid('Missing embedded PNG ending.');
}

// LZ4 block offsets address already-produced bytes. Counting them validates the
// sequence boundaries and declared output size without expanding even one match.
function checkLz4(block: Buffer, rawLength: number) {
  let pos = 0, produced = 0;
  function length(nibble: number) {
    let value = nibble;
    if (nibble === 15) {
      let extra: number;
      do {
        if (pos === block.length) invalid('Truncated LZ4 length.');
        extra = block[pos++]!;
        value += extra;
      } while (extra === 255);
    }
    return value;
  }
  while (pos < block.length) {
    const token = block[pos++]!, literals = length(token >>> 4);
    if (literals > block.length - pos) invalid('Truncated LZ4 literal data.');
    pos += literals;
    produced += literals;
    if (pos === block.length) {
      if (produced !== rawLength) invalid('LZ4 output length disagrees with the mipmap header.');
      return;
    }
    if (pos + 2 > block.length) invalid('Missing LZ4 match offset.');
    const distance = block.readUInt16LE(pos);
    pos += 2;
    if (!distance || distance > produced) invalid('Invalid LZ4 match offset.');
    produced += 4 + length(token & 15);
    if (produced > rawLength) invalid('LZ4 match exceeds the declared output length.');
  }
  invalid('Missing LZ4 final literal sequence.');
}

// Walk little-endian records in place. Payload lengths never determine an allocation.
export function checkSceneTexture(data: Buffer, expected?: Size): TextureCheck {
  let offset = 0;
  function take(bytes: number, field: string) {
    if (bytes < 0 || bytes > data.length - offset) invalid(`Truncated or invalid ${field} at byte ${offset}.`);
    const start = offset;
    offset += bytes;
    return start;
  }
  function int(field: string) { return data.readInt32LE(take(4, field)); }
  function positive(field: string) {
    const value = int(field);
    if (value < 1) invalid(`Invalid ${field}: ${value}.`);
    return value;
  }
  function version(section: string) {
    const start = take(9, section);
    // latin1 preserves high bits; the Node ASCII decoder would silently mask them.
    const tag = data.toString('latin1', start, offset);
    if (!tag.startsWith(section) || !/^\d{4}\x00$/.test(tag.slice(4))) invalid(`Invalid ${section} marker at byte ${start}.`);
    if (offset === data.length) invalid(`Missing ${section} body.`);
    return Number(tag.slice(4, 8));
  }
  const unsupported = (reason: string): TextureCheck => ({ status: 'unsupported', reason });
  try {
    const container = version('TEXV');
    if (container !== 5) return unsupported(`Unknown TEXV version ${container}.`);
    const info = version('TEXI');
    if (info !== 1) return unsupported(`Unknown TEXI version ${info}.`);
    const format = int('pixel format'), flags = int('flags');
    const width = positive('texture width'), height = positive('texture height');
    const imageWidth = positive('image width'), imageHeight = positive('image height');
    const volume = Boolean(flags & 0x40), animated = Boolean(flags & 4);
    if (volume) positive('volume depth');
    take(4, 'texture metadata');
    const layout = version('TEXB');
    if (layout < 1 || layout > 4) return unsupported(`Unknown TEXB version ${layout}.`);
    const images = positive('image count');
    const embeddedFormat = layout >= 3 ? int('embedded image format') : -1;
    if (layout === 4 && int('container mode') !== 0) {
      if (offset === data.length) invalid('Missing extended TEXB image data.');
      return unsupported('Extended TEXB0004 mode requires engine verification.');
    }
    if (expected && (expected.width !== imageWidth || expected.height !== imageHeight ||
        format !== 0 || images !== 1 || volume || animated)) invalid('Output does not match the requested 2D RGBA8888 image dimensions or layout.');

    let records = 0;
    for (let image = 0; image < images; image++) {
      const levels = positive('mipmap count');
      if (expected && levels !== 1) invalid('Output was compiled with unexpected mipmaps.');
      const minLevelBytes = 13 + (volume ? 4 : 0) + (layout >= 2 ? 8 : 0);
      if (levels > (data.length - offset) / minLevelBytes) invalid('Mipmap table exceeds the remaining bytes.');
      records += levels;
      if (records > 65536) return unsupported('Texture exceeds the 65536 mipmap inspection budget.');
      for (let level = 0; level < levels; level++) {
        const w = positive('mipmap width'), h = positive('mipmap height');
        const depth = volume ? positive('mipmap depth') : 1;
        if (expected) {
          const matchesStorage = w === width && h === height;
          const matchesImage = w === imageWidth && h === imageHeight;
          if (w < imageWidth || h < imageHeight || (!matchesStorage && !matchesImage)) {
            invalid('Mipmap dimensions do not cover the requested image or disagree with the image header.');
          }
        }
        const compression = layout >= 2 ? int('compression') : 0;
        const raw = layout >= 2 ? int('uncompressed length') : 0;
        const stored = positive('stored length'), start = take(stored, 'mipmap payload');
        if (compression !== 0 && compression !== 1) return unsupported(`Unknown compression mode ${compression}.`);
        if (raw < 0 || (compression === 1 && raw === 0)) invalid('Invalid uncompressed length.');
        if (!compression && raw !== 0 && raw !== stored) invalid('Uncompressed payload length mismatch.');
        if (expected && embeddedFormat !== -1 && !(embeddedFormat === 13 && !compression)) {
          return unsupported('Unrecognized embedded payload for official PNG compilation.');
        }
        if (compression) checkLz4(data.subarray(start, offset), raw);
        if (!compression && embeddedFormat === 13) checkPng(data.subarray(start, offset), expected);
        if (embeddedFormat === -1 && format === 0 && (compression ? raw : stored) !== w * h * depth * 4) {
          invalid('RGBA8888 payload length disagrees with the mipmap dimensions.');
        }
      }
    }
    if (animated) {
      const framesVersion = version('TEXS');
      if (framesVersion < 1 || framesVersion > 3) return unsupported(`Unknown TEXS version ${framesVersion}.`);
      const frames = positive('animation frame count');
      if (framesVersion === 3) take(8, 'animation dimensions');
      take(frames * 32, 'animation frames');
    }
    if (offset !== data.length) return unsupported('Additional texture data follows the known sections.');
    return { status: 'checked' };
  } catch (error) {
    if (error instanceof Fault && error.code === 'INVALID_TEXTURE') return { status: 'invalid', reason: error.message };
    throw error;
  }
}

export function requireCompiledTexture(data: Buffer, expected: Size) {
  const check = checkSceneTexture(data, expected);
  if (check.status !== 'checked') invalid(check.reason);
}
