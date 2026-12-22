import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import { config } from '../config.js';
import { iou, type Detection } from './tracker.js';

export const LABELS = [
  'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
  'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow',
  'elephant', 'bear', 'zebra', 'giraffe', 'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee',
  'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard',
  'tennis racket', 'bottle', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple',
  'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch',
  'potted plant', 'bed', 'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard',
  'cell phone', 'microwave', 'oven', 'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase', 'scissors',
  'teddy bear', 'hair drier', 'toothbrush',
];

const NMS_IOU = 0.45;

/** YOLOX exported to ONNX (raw grid output, decoded here). */
export class Detector {
  private constructor(
    private readonly session: ort.InferenceSession,
    private readonly size: number,
  ) {}

  static async load(path = config.modelPath): Promise<Detector> {
    const session = await ort.InferenceSession.create(path);
    const meta = session.inputMetadata[0];
    const side = meta && 'shape' in meta ? Number(meta.shape[2]) : NaN;
    return new Detector(session, Number.isFinite(side) ? side : 640);
  }

  async detect(jpeg: Buffer, minScore: number): Promise<Detection[]> {
    const { size } = this;
    const { data, info } = await sharp(jpeg)
      .resize(size, size, { fit: 'inside' })
      .removeAlpha()
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });

    // Planar BGR, 0..255, picture at the top left, the rest padded with grey 114.
    const plane = size * size;
    const input = new Float32Array(3 * plane).fill(114);
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        const from = (y * info.width + x) * info.channels;
        const to = y * size + x;
        input[to] = data[from + 2]!;
        input[plane + to] = data[from + 1]!;
        input[2 * plane + to] = data[from]!;
      }
    }

    const tensor = new ort.Tensor('float32', input, [1, 3, size, size]);
    const result = await this.session.run({ [this.session.inputNames[0]!]: tensor });
    const out = result[this.session.outputNames[0]!]!.data as Float32Array;
    return this.decode(out, info.width, info.height, minScore);
  }

  private decode(out: Float32Array, width: number, height: number, minScore: number): Detection[] {
    const stride = 5 + LABELS.length;
    const found: Detection[] = [];
    let row = 0;
    for (const cell of [8, 16, 32]) {
      const cells = this.size / cell;
      for (let gy = 0; gy < cells; gy++) {
        for (let gx = 0; gx < cells; gx++, row += stride) {
          const objectness = out[row + 4]!;
          if (objectness < minScore) continue;
          let best = 0;
          for (let c = 1; c < LABELS.length; c++) if (out[row + 5 + c]! > out[row + 5 + best]!) best = c;
          const score = objectness * out[row + 5 + best]!;
          if (score < minScore) continue;
          const w = Math.exp(out[row + 2]!) * cell;
          const h = Math.exp(out[row + 3]!) * cell;
          const left = Math.max(0, ((out[row]! + gx) * cell - w / 2) / width);
          const top = Math.max(0, ((out[row + 1]! + gy) * cell - h / 2) / height);
          const right = Math.min(1, ((out[row]! + gx) * cell + w / 2) / width);
          const bottom = Math.min(1, ((out[row + 1]! + gy) * cell + h / 2) / height);
          if (right <= left || bottom <= top) continue;
          found.push({ label: LABELS[best]!, score, x: left, y: top, w: right - left, h: bottom - top });
        }
      }
    }
    found.sort((a, b) => b.score - a.score);
    const kept: Detection[] = [];
    for (const d of found) {
      if (!kept.some((k) => k.label === d.label && iou(k, d) > NMS_IOU)) kept.push(d);
    }
    return kept;
  }
}
