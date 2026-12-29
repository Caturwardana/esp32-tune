// Table operations — port of libretune-core/src/table_ops.rs.
// Pure grid math matching LibreTune/TunerStudio: set equal, add offset,
// scale, interpolate (bilinear), interpolate linear (row/col), smooth,
// and re-bin with bilinear interpolation or index copy.
// Every operation guards against out-of-range selection (no panic, no NaN).

export type Cell = [number, number]; // [row, col]

/** Set selected cells to a value. */
export function setEqual(grid: number[][], sel: Cell[], value: number): number[][] {
  const out = grid.map((r) => r.slice());
  for (const [y, x] of sel) {
    if (out[y]?.[x] !== undefined) out[y][x] = value;
  }
  return out;
}

/** Add an offset to selected cells. */
export function addOffset(grid: number[][], sel: Cell[], offset: number): number[][] {
  const out = grid.map((r) => r.slice());
  for (const [y, x] of sel) {
    if (out[y]?.[x] !== undefined) out[y][x] += offset;
  }
  return out;
}

/** Multiply selected cells by a scale factor. */
export function scale(grid: number[][], sel: Cell[], factor: number): number[][] {
  const out = grid.map((r) => r.slice());
  for (const [y, x] of sel) {
    if (out[y]?.[x] !== undefined) out[y][x] *= factor;
  }
  return out;
}

/** Interpolate the selection's bounding box by bilinearly blending its four corners. */
export function interpolate(grid: number[][], sel: Cell[]): number[][] {
  const out = grid.map((r) => r.slice());
  if (sel.length < 4) return out;
  const minX = Math.min(...sel.map(([, x]) => x));
  const maxX = Math.max(...sel.map(([, x]) => x));
  const minY = Math.min(...sel.map(([y]) => y));
  const maxY = Math.max(...sel.map(([y]) => y));
  const rows = out.length;
  const cols = out[0]?.length || 0;
  if (maxY >= rows || maxX >= cols) return out;
  const tl = out[minY][minX], tr = out[minY][maxX];
  const bl = out[maxY][minX], br = out[maxY][maxX];
  const ySpan = (maxY - minY) as number;
  const xSpan = (maxX - minX) as number;
  for (let y = minY; y <= maxY; y++) {
    const yr = ySpan > 0 ? (y - minY) / ySpan : 0;
    for (let x = minX; x <= maxX; x++) {
      const xr = xSpan > 0 ? (x - minX) / xSpan : 0;
      out[y][x] = tl * (1 - yr) * (1 - xr) + tr * (1 - yr) * xr + bl * yr * (1 - xr) + br * yr * xr;
    }
  }
  return out;
}

export type Axis = 'row' | 'col';

/** Interpolate selected cells linearly along an axis (row = horizontal, col = vertical). */
export function interpolateLinear(grid: number[][], sel: Cell[], axis: Axis): number[][] {
  const out = grid.map((r) => r.slice());
  if (!sel.length) return out;
  let minX = Number.MAX_SAFE_INTEGER, maxX = 0, minY = Number.MAX_SAFE_INTEGER, maxY = 0;
  for (const [y, x] of sel) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const rows = out.length, cols = out[0]?.length || 0;
  if (maxY >= rows || maxX >= cols) return out;
  const inSel = (y: number, x: number) => sel.some(([sy, sx]) => sy === y && sx === x);
  if (axis === 'row') {
    for (let y = minY; y <= maxY; y++) {
      const start = out[y][minX], end = out[y][maxX];
      const span = (maxX - minX) as number;
      if (span > 0) for (let x = minX; x <= maxX; x++) {
        if (inSel(y, x)) out[y][x] = start + (end - start) * ((x - minX) / span);
      }
    }
  } else {
    for (let x = minX; x <= maxX; x++) {
      const start = out[minY][x], end = out[maxY][x];
      const span = (maxY - minY) as number;
      if (span > 0) for (let y = minY; y <= maxY; y++) {
        if (inSel(y, x)) out[y][x] = start + (end - start) * ((y - minY) / span);
      }
    }
  }
  return out;
}

/** Smooth selected cells with a 3×3 Gaussian kernel (sigma = factor). */
export function smooth(grid: number[][], sel: Cell[], factor: number): number[][] {
  const out = grid.map((r) => r.slice());
  if (factor <= 0) return out;
  const rows = out.length, cols = out[0]?.length || 0;
  if (sel.some(([y, x]) => y >= rows || x >= cols)) return out;
  const twoSigmaSq = 2 * factor * factor || 1;
  for (const [y, x] of sel) {
    let sum = 0, ws = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const ny = y + dy, nx = x + dx;
      if (ny >= 0 && ny < rows && nx >= 0 && nx < cols) {
        const d2 = dy * dy + dx * dx;
        const w = Math.exp(-d2 / twoSigmaSq);
        sum += out[ny][nx] * w;
        ws += w;
      }
    }
    if (ws > 0) out[y][x] = sum / ws;
  }
  return out;
}

function getValue(g: number[][], y: number, x: number): number {
  return g[y]?.[x] ?? 0;
}

function findSurrounding(value: number, bins: number[]): [number, number, number] {
  if (!bins.length) return [0, 0, 0];
  if (value <= bins[0]) return [0, 0, 0];
  const last = bins.length - 1;
  if (value >= bins[last]) return [last, last, 0];
  for (let i = 0; i < last; i++) {
    const l = bins[i], r = bins[i + 1];
    if (value >= l && value <= r) {
      const span = r - l;
      return [i, i + 1, Math.abs(span) < 1e-12 ? 0 : (value - l) / span];
    }
  }
  return [last, last, 0];
}

function bilinear(targetX: number, targetY: number, xBins: number[], yBins: number[], z: number[][]): number {
  const [x0, x1, tx] = findSurrounding(targetX, xBins);
  const [y0, y1, ty] = findSurrounding(targetY, yBins);
  const v00 = getValue(z, y0, x0), v10 = getValue(z, y0, x1);
  const v01 = getValue(z, y1, x0), v11 = getValue(z, y1, x1);
  const top = v00 + (v10 - v00) * tx;
  const bottom = v01 + (v11 - v01) * tx;
  return top + (bottom - top) * ty;
}

export interface RebinResult {
  xBins: number[];
  yBins: number[];
  z: number[][];
}

/** Re-bin a table onto new axes, optionally bilinear-interpolating Z. */
export function rebin(
  oldXBins: number[], oldYBins: number[], oldZ: number[][],
  newXBins: number[], newYBins: number[], interpolateZ: boolean,
): RebinResult {
  const nx = newXBins.length, ny = newYBins.length;
  const z: number[][] = Array.from({ length: ny }, () => new Array(nx).fill(0));
  if (interpolateZ) {
    for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
      z[y][x] = bilinear(newXBins[x], newYBins[y], oldXBins, oldYBins, oldZ);
    }
  } else {
    const oy = oldZ.length;
    if (oy === 0) return { xBins: newXBins, yBins: newYBins, z };
    const ox = oldZ[0]?.length || 0;
    for (let y = 0; y < ny; y++) {
      const oldRow = oldZ[Math.min(y, oy - 1)];
      for (let x = 0; x < nx; x++) {
        z[y][x] = ox ? oldRow[Math.min(x, ox - 1)] : 0;
      }
    }
  }
  return { xBins: newXBins, yBins: newYBins, z };
}
