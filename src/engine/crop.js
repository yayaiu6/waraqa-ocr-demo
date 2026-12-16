// Waraqa 0.1.2, book/analyze.py: line_crop.
function round(value) {
  const floor = Math.floor(value);
  return value - floor === 0.5 ? floor + (floor % 2 !== 0 ? 1 : 0) : Math.round(value);
}

export function lineCrop(gray, width, height, box, neighbors) {
  const [x0, y0, x1, y1] = box;
  const h = Math.max(4, y1 - y0);
  const centerY = (y0 + y1) / 2;
  let top = 0;
  let bottom = height;
  for (const [neighborIndex, neighbor] of neighbors.entries()) {
    if (neighbor === box) continue;
    const [a, b, c, d] = neighbor;
    if (Math.min(x1, c) <= Math.max(x0, a)) continue;
    const neighborCenterY = (b + d) / 2;
    if (neighborCenterY < centerY) top = Math.max(top, Math.min((d + y0) / 2, y0 + 0.12 * h));
    else if (neighborCenterY > centerY) bottom = Math.min(bottom, Math.max((y1 + b) / 2, y1 - 0.12 * h));
  }
  let left = Math.max(0, round(x0 - 0.25 * h));
  let right = Math.min(width, round(x1 + 0.25 * h));
  let start = Math.max(0, round(Math.max(top, y0 - 0.14 * h)));
  let end = Math.min(height, round(Math.min(bottom, y1 + 0.14 * h)));
  if (end <= start) [start, end] = [Math.max(0, round(y0)), Math.min(height, round(y1))];
  if (right <= left) [left, right] = [Math.max(0, round(x0)), Math.min(width, round(x1))];
  if (end <= start || right <= left) return { data: new Uint8Array(), width: 0, height: 0 };

  const padLeft = Math.max(0, left - round(x0 - 0.35 * h));
  const padRight = Math.max(0, round(x1 + 0.35 * h) - right);
  const padTop = Math.max(0, start - round(y0 - 0.18 * h));
  const padBottom = Math.max(0, round(y1 + 0.18 * h) - end);
  const cropWidth = right - left + padLeft + padRight;
  const cropHeight = end - start + padTop + padBottom;
  const data = new Uint8Array(cropWidth * cropHeight);
  if (padLeft || padRight || padTop || padBottom) {
    const hist = new Uint32Array(256);
    for (let y = start; y < end; y += 1) {
      for (let x = left; x < right; x += 1) hist[gray[y * width + x]] += 1;
    }
    // NumPy's linear percentile, floored to uint8 for the border value.
    const rank = ((right - left) * (end - start) - 1) * 0.9;
    let count = 0;
    let lower = 0;
    let upper = 0;
    for (let value = 0; value < hist.length; value += 1) {
      count += hist[value];
      if (count <= Math.floor(rank)) lower = value + 1;
      if (count > Math.ceil(rank)) { upper = value; break; }
    }
    data.fill(Math.floor(lower + (upper - lower) * (rank % 1)));
  }
  for (let y = start; y < end; y += 1) {
    data.set(gray.subarray(y * width + left, y * width + right), (y - start + padTop) * cropWidth + padLeft);
  }
  return { data, width: cropWidth, height: cropHeight };
}
