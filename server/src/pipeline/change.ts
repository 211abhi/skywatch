import sharp from 'sharp';

export const GRID_W = 320;
export const GRID_H = 180;
const PIXEL_DELTA = 22;
/** The background absorbs a permanent change over roughly this long, so sun and shadows fade in. */
const LEARN_SECONDS = 60;

export async function toGrid(jpeg: Buffer): Promise<Uint8Array> {
  const { data } = await sharp(jpeg)
    .resize(GRID_W, GRID_H, { fit: 'fill' })
    .greyscale()
    .blur(1)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data;
}

/** Share of the picture that must differ. 5% at sensitivity 0, 0.32% at 0.5, 0.02% at 1. */
export function changeThreshold(sensitivity: number): number {
  return 0.05 * Math.pow(0.004, sensitivity);
}

/** change = frame - background, with a background that learns slowly. */
export class ChangeDetector {
  private background: Float32Array | null = null;

  constructor(private readonly fps: number) {}

  /** Returns the share of pixels (0..1) that differ from the background. */
  measure(grid: Uint8Array): number {
    if (!this.background) {
      this.background = Float32Array.from(grid);
      return 0;
    }
    const bg = this.background;
    // Remove the overall brightness shift first: a cloud or auto-exposure is not an event.
    let shift = 0;
    for (let i = 0; i < grid.length; i++) shift += grid[i]! - bg[i]!;
    shift /= grid.length;

    const rate = 1 / (this.fps * LEARN_SECONDS);
    let changed = 0;
    for (let i = 0; i < grid.length; i++) {
      const diff = grid[i]! - bg[i]!;
      if (Math.abs(diff - shift) > PIXEL_DELTA) changed++;
      bg[i]! += diff * rate;
    }
    return changed / grid.length;
  }
}
