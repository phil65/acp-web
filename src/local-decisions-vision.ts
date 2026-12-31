/**
 * Image preprocessing for `d1-omni-600M` (LFM2-VL smart resize, optional 512 px tiles + thumbnail,
 * antialiased bilinear triangle filter, RGB normalized to `[-1, 1]`, 16 px patches padded to 1024).
 *
 * Port of `d1-omni`'s `vision.py` / `open-d1-webgpu/vision.js`. Zero runtime dependencies.
 */

const TILE = 512;
const PATCH = 16;
const MAX_PATCHES = 1024;

export interface VisionLayout {
  grid: [number, number];
  thumbnail: [number, number];
  tiled: boolean;
}

export interface VisionPreprocessResult {
  pixels: Float32Array;
  mask: BigInt64Array;
  shapes: BigInt64Array;
  n: number;
  prefix: number;
}

export interface DecodedRgbImage {
  rgb: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Python's `round()` (round-half-to-even), matching upstream `vision.py`. */
function pyRound(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** Computes LFM2-VL's thumbnail size and optional 512 px tile grid for an image. */
export function visionLayout(width: number, height: number): VisionLayout {
  const factor = 32;
  const maximum = 256 * 1024;
  const minimum = 64 * 1024;
  let h = Math.max(factor, pyRound(height / factor) * factor);
  let w = Math.max(factor, pyRound(width / factor) * factor);
  if (h * w > maximum) {
    const beta = Math.sqrt((height * width) / maximum);
    h = Math.max(factor, Math.floor(height / beta / factor) * factor);
    w = Math.max(factor, Math.floor(width / beta / factor) * factor);
  } else if (h * w < minimum) {
    const beta = Math.sqrt(minimum / (height * width));
    h = Math.ceil((height * beta) / factor) * factor;
    w = Math.ceil((width * beta) / factor) * factor;
  }
  const large =
    Math.max(16, pyRound(height / factor) * factor) * Math.max(16, pyRound(width / factor) * factor) > maximum * 2;
  let grid: [number, number] = [1, 1];
  if (large) {
    const set = new Map<string, [number, number]>();
    for (let n = 2; n <= 10; n++) {
      for (let x = 1; x <= n; x++) {
        for (let y = 1; y <= n; y++) {
          if (x * y >= 2 && x * y <= 10) set.set(`${x},${y}`, [x, y]);
        }
      }
    }
    const ratios = [...set.values()].sort((a, b) => a[0] * a[1] - b[0] * b[1]);
    let best = Infinity;
    for (const r of ratios) {
      const diff = Math.abs(width / height - r[0] / r[1]);
      if (diff < best || (diff === best && width * height > 0.5 * TILE * TILE * r[0] * r[1])) {
        grid = r;
        best = diff;
      }
    }
  }
  return { grid, thumbnail: [h, w], tiled: large };
}

/** PIL / torchvision antialiased bilinear (triangle filter), uint8 in and out. */
function bilinearWeights(inSize: number, outSize: number): { lo: number; ws: number[] }[] {
  const scale = inSize / outSize;
  const support = Math.max(scale, 1);
  const out: { lo: number; ws: number[] }[] = [];
  for (let i = 0; i < outSize; i++) {
    const center = (i + 0.5) * scale;
    const lo = Math.max(0, Math.floor(center - support + 0.5));
    const hi = Math.min(inSize, Math.floor(center + support + 0.5));
    const ws: number[] = [];
    let total = 0;
    for (let j = lo; j < hi; j++) {
      const x = (j - center + 0.5) / support;
      const w = Math.max(0, 1 - Math.abs(x));
      ws.push(w);
      total += w;
    }
    out.push({ lo, ws: ws.map((w) => (total ? w / total : 0)) });
  }
  return out;
}

function resizeRGB(src: Uint8ClampedArray, sw: number, sh: number, dw: number, dh: number): Uint8ClampedArray {
  const wx = bilinearWeights(sw, dw);
  const wy = bilinearWeights(sh, dh);
  const mid = new Uint8ClampedArray(dw * sh * 3);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < dw; x++) {
      const { lo, ws } = wx[x]!;
      for (let c = 0; c < 3; c++) {
        let s = 0;
        for (let k = 0; k < ws.length; k++) s += ws[k]! * src[(y * sw + lo + k) * 3 + c]!;
        mid[(y * dw + x) * 3 + c] = Math.round(s);
      }
    }
  }
  const out = new Uint8ClampedArray(dw * dh * 3);
  for (let y = 0; y < dh; y++) {
    const { lo, ws } = wy[y]!;
    for (let x = 0; x < dw; x++) {
      for (let c = 0; c < 3; c++) {
        let s = 0;
        for (let k = 0; k < ws.length; k++) s += ws[k]! * mid[((lo + k) * dw + x) * 3 + c]!;
        out[(y * dw + x) * 3 + c] = Math.round(s);
      }
    }
  }
  return out;
}

/** Converts uint8 RGB pixels (no alpha) into `vision_encoder_fp16` ONNX input tensors. */
export function preprocessVision(rgb: Uint8ClampedArray, width: number, height: number): VisionPreprocessResult {
  const plan = visionLayout(width, height);
  const crops: { data: Uint8ClampedArray; h: number; w: number }[] = [];
  if (plan.tiled) {
    const [gw, gh] = plan.grid;
    const big = resizeRGB(rgb, width, height, gw * TILE, gh * TILE);
    for (let r = 0; r < gh; r++) {
      for (let c = 0; c < gw; c++) {
        const tile = new Uint8ClampedArray(TILE * TILE * 3);
        for (let y = 0; y < TILE; y++) {
          const off = ((r * TILE + y) * gw * TILE + c * TILE) * 3;
          tile.set(big.subarray(off, off + TILE * 3), y * TILE * 3);
        }
        crops.push({ data: tile, h: TILE, w: TILE });
      }
    }
  }
  const [th, tw] = plan.thumbnail;
  crops.push({ data: resizeRGB(rgb, width, height, tw, th), h: th, w: tw });
  const n = crops.length;
  const D = 3 * PATCH * PATCH;
  const pixels = new Float32Array(n * MAX_PATCHES * D);
  const mask = new BigInt64Array(n * MAX_PATCHES);
  const shapes = new BigInt64Array(n * 2);
  let prefix = 0;
  crops.forEach((crop, i) => {
    const ph = crop.h / PATCH;
    const pw = crop.w / PATCH;
    shapes[2 * i] = BigInt(ph);
    shapes[2 * i + 1] = BigInt(pw);
    prefix += (ph * pw) / 4;
    for (let py = 0; py < ph; py++) {
      for (let px = 0; px < pw; px++) {
        const p = py * pw + px;
        mask[i * MAX_PATCHES + p] = 1n;
        const base = (i * MAX_PATCHES + p) * D;
        for (let y = 0; y < PATCH; y++) {
          for (let x = 0; x < PATCH; x++) {
            const s = ((py * PATCH + y) * crop.w + px * PATCH + x) * 3;
            const d = base + (y * PATCH + x) * 3;
            for (let c = 0; c < 3; c++) {
              pixels[d + c] = (crop.data[s + c]! - 127.5) / 127.5;
            }
          }
        }
      }
    }
  });
  return { pixels, mask, shapes, n, prefix };
}

/** Decodes an image `Blob` to tightly packed uint8 RGB in a browser or Web Worker. */
export async function decodeImageToRgb(blob: Blob): Promise<DecodedRgbImage> {
  if (typeof createImageBitmap !== "function") {
    throw new Error(
      "createImageBitmap is not available in this runtime; pass options.decodeImage to decode images outside a browser.",
    );
  }
  const bmp = await createImageBitmap(blob, {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
    imageOrientation: "none",
  });
  try {
    const { width, height } = bmp;
    let rgba: Uint8ClampedArray;
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("Failed to acquire 2D context on OffscreenCanvas");
      ctx.drawImage(bmp, 0, 0);
      rgba = ctx.getImageData(0, 0, width, height).data;
    } else if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("Failed to acquire 2D context on canvas");
      ctx.drawImage(bmp, 0, 0);
      rgba = ctx.getImageData(0, 0, width, height).data;
    } else {
      throw new Error("Neither OffscreenCanvas nor document is available; pass options.decodeImage.");
    }
    const rgb = new Uint8ClampedArray(width * height * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rgb[j] = rgba[i]!;
      rgb[j + 1] = rgba[i + 1]!;
      rgb[j + 2] = rgba[i + 2]!;
    }
    return { rgb, width, height };
  } finally {
    bmp.close?.();
  }
}
