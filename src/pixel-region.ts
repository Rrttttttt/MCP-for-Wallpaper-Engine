import sharp from 'sharp';
import { Fault } from './files.js';

export interface PixelRegion {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const maxRegionPixels = 1920 * 1080;
interface FrameSize { width: number; height: number }

// One instance per observe call. Only the preceding region is retained for comparison.
export class PixelRegionAnalysis {
  private previous?: FrameSize & { dpi?: number; pixels: Buffer };

  constructor(private readonly region: PixelRegion) {
    const { left, top, width, height } = region;
    if (![left, top, width, height].every(Number.isSafeInteger) || left < 0 || top < 0 ||
        width < 1 || height < 1 || width * height > maxRegionPixels) {
      throw new Fault('INVALID_PIXEL_REGION', 'Use a positive integer rectangle of at most 2073600 pixels.');
    }
  }

  async measure(png: Buffer, size: FrameSize, dpi?: number) {
    const prior = this.previous;
    this.previous = undefined;
    const { left, top, width, height } = this.region;
    if (left + width > size.width || top + height > size.height) {
      throw new Fault('PIXEL_REGION_OUT_OF_BOUNDS', 'The requested rectangle extends beyond this captured frame.');
    }
    const pixels = await sharp(png, { limitInputPixels: 16_777_216 })
      .timeout({ seconds: 3 })
      .extract(this.region).toColourspace('srgb').flatten({ background: '#000' })
      .raw({ depth: 'uchar' }).toBuffer();
    const count = width * height;
    if (pixels.length !== count * 3) throw new Fault('INVALID_PIXEL_DATA', 'Expected three 8-bit RGB channels.');

    const baseline = prior && prior.width === size.width && prior.height === size.height && prior.dpi === dpi
      ? prior.pixels : undefined;
    let red = 0, green = 0, blue = 0, changedPixels = 0, totalDelta = 0;
    let minX = width, minY = height, maxX = -1, maxY = -1;
    for (let i = 0; i < pixels.length; i += 3) {
      const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!;
      red += r;
      green += g;
      blue += b;
      if (!baseline) continue;
      const delta = Math.abs(r - baseline[i]!) + Math.abs(g - baseline[i + 1]!) + Math.abs(b - baseline[i + 2]!);
      if (delta === 0) continue;
      changedPixels++;
      totalDelta += delta;
      const index = i / 3, x = index % width, y = Math.floor(index / width);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    this.previous = { ...size, dpi, pixels };
    const bounds = changedPixels
      ? { left: left + minX, top: top + minY, width: maxX - minX + 1, height: maxY - minY + 1 }
      : null;
    return {
      status: 'measured' as const, region: this.region, meanRgb: [red / count, green / count, blue / count],
      difference: baseline ? { changedPixels, meanAbsoluteRgb: totalDelta / (3 * count), bounds } : null
    };
  }
}
