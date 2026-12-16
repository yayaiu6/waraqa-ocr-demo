import Clipper from "clipper-lib";

let runtime;
export function vision() {
  return runtime ??= import("@techstark/opencv-js").then(({ default: cv }) => cv);
}

export function roundEven(value) {
  const floor = Math.floor(value);
  return value - floor === 0.5 ? floor + (floor & 1) : Math.round(value);
}

function percentiles(pixels, low, high) {
  const counts = new Uint32Array(256);
  for (const value of pixels) counts[value] += 1;
  const quantile = (fraction) => {
    const rank = (pixels.length - 1) * fraction;
    let count = 0, lower;
    for (let i = 0; i < counts.length; i += 1) {
      count += counts[i];
      if (lower === undefined && count > Math.floor(rank)) lower = i;
      if (count > Math.ceil(rank)) return lower + (i - lower) * (rank % 1);
    }
    return 0;
  };
  return [quantile(low), quantile(high)];
}

export function recognitionInput(cv, pixels, width, height, lineHeight = 64, maxWidth = 2048) {
  let [low, high] = percentiles(pixels, 0.01, 0.99);
  const side = Math.min(width, height);
  if (side >= 4 && high - low >= 25) {
    let bright = 0;
    for (const value of pixels) bright += Number(value > (low + high) / 2);
    if (bright * 2 < pixels.length) pixels = pixels.map((value) => 255 - value);
  }
  const image = cv.matFromArray(height, width, cv.CV_8UC1, pixels);
  const resized = new cv.Mat();
  try {
    if (side >= 8) {
      const size = Math.max(3, Math.floor(side / 3) | 1);
      const dimensions = new cv.Size(size, size);
      const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, dimensions);
      const paper = new cv.Mat();
      try {
        cv.morphologyEx(image, paper, cv.MORPH_CLOSE, kernel);
        cv.blur(paper, paper, dimensions);
        const [darkPaper, lightPaper] = percentiles(paper.data, 0.05, 0.95);
        if (lightPaper - darkPaper > 40) {
          for (let i = 0; i < pixels.length; i += 1) {
            image.data[i] = Math.min(255, Math.fround(Math.fround(image.data[i] / Math.max(paper.data[i], 1)) * 255));
          }
        }
      } finally {
        kernel.delete(); paper.delete();
      }
    }
    if (side >= 4) {
      [low, high] = percentiles(image.data, 0.01, 0.99);
      if (high - low >= 25 && high - low < 100) {
        const scale = Math.fround(255 / (high - low));
        for (let i = 0; i < pixels.length; i += 1) {
          image.data[i] = Math.min(255, Math.max(0, Math.fround(Math.fround(image.data[i] - Math.fround(low)) * scale)));
        }
      }
    }
    const scaledWidth = Math.max(8, Math.min(maxWidth, roundEven(width * lineHeight / height)));
    cv.resize(image, resized, new cv.Size(scaledWidth, lineHeight), 0, 0,
      height < lineHeight ? cv.INTER_CUBIC : cv.INTER_AREA);
    return { output: Float32Array.from(resized.data, (value) => 1 - Math.fround(value / 255)),
      width: scaledWidth, height: lineHeight };
  } finally {
    image.delete(); resized.delete();
  }
}

export function dbnetImage(cv, gray, width, height) {
  const source = cv.matFromArray(height, width, cv.CV_8UC1, gray);
  const padded = new cv.Mat();
  const enlarged = new cv.Mat();
  const resized = new cv.Mat();
  try {
    let working = source;
    const margin = height < 160 ? 8 : 0;
    let sx = 1, sy = 1;
    if (margin) {
      cv.copyMakeBorder(source, padded, 8, 8, 8, 8, cv.BORDER_REPLICATE);
      const zoom = Math.max(1, Math.min(4, 160 / padded.rows));
      working = padded;
      if (zoom > 1) {
        cv.resize(padded, enlarged, new cv.Size(0, 0), zoom, zoom, cv.INTER_CUBIC);
        working = enlarged;
        sx = enlarged.cols / padded.cols;
        sy = enlarged.rows / padded.rows;
      }
    }
    const ratio = Math.min(1, 960 / Math.max(working.cols, working.rows));
    const dim = (value) => Math.max(32, roundEven(Math.trunc(value * ratio) / 32) * 32);
    const w = dim(working.cols), h = dim(working.rows);
    cv.resize(working, resized, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR);
    const plane = w * h;
    const data = new Float32Array(3 * plane);
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (let channel = 0; channel < 3; channel += 1) {
      for (let i = 0; i < plane; i += 1) {
        data[channel * plane + i] = Math.fround(Math.fround(Math.fround(resized.data[i] / 255) -
          Math.fround(mean[channel])) / Math.fround(std[channel]));
      }
    }
    return { data, shape: [1, 3, h, w], width, height, transformedWidth: working.cols,
      transformedHeight: working.rows, margin, sx, sy };
  } finally {
    source.delete(); padded.delete(); enlarged.delete(); resized.delete();
  }
}

function rectangle(cv, contour) {
  const rect = cv.minAreaRect(contour);
  const points = cv.RotatedRect.points(rect).sort((a, b) => a.x - b.x);
  const left = points.slice(0, 2).sort((a, b) => a.y - b.y);
  const right = points.slice(2).sort((a, b) => a.y - b.y);
  return { points: [left[0], right[0], right[1], left[1]], size: Math.min(rect.size.width, rect.size.height) };
}

function polygonScore(cv, map, points) {
  const clamp = (v, limit) => Math.max(0, Math.min(limit - 1, v));
  const x0 = clamp(Math.floor(Math.min(...points.map(({ x }) => x))), map.cols);
  const x1 = clamp(Math.ceil(Math.max(...points.map(({ x }) => x))), map.cols);
  const y0 = clamp(Math.floor(Math.min(...points.map(({ y }) => y))), map.rows);
  const y1 = clamp(Math.ceil(Math.max(...points.map(({ y }) => y))), map.rows);
  const roi = map.roi(new cv.Rect(x0, y0, x1 - x0 + 1, y1 - y0 + 1));
  const mask = cv.Mat.zeros(roi.rows, roi.cols, cv.CV_8UC1);
  const polygon = cv.matFromArray(4, 1, cv.CV_32SC2, points.flatMap(({ x, y }) =>
    [Math.trunc(x - x0), Math.trunc(y - y0)]));
  const polygons = new cv.MatVector();
  try {
    polygons.push_back(polygon);
    cv.fillPoly(mask, polygons, new cv.Scalar(1));
    return cv.mean(roi, mask)[0];
  } finally {
    polygons.delete(); polygon.delete(); mask.delete(); roi.delete();
  }
}

export function dbnetPolygons(cv, probability, mapWidth, mapHeight, image, rejected) {
  const map = cv.matFromArray(mapHeight, mapWidth, cv.CV_32FC1, probability);
  const mask = new cv.Mat(mapHeight, mapWidth, cv.CV_8UC1);
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  const detections = [];
  try {
    for (let i = 0; i < probability.length; i += 1) mask.data[i] = probability[i] > 0.3 ? 255 : 0;
    cv.findContours(mask, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < Math.min(contours.size(), 1000); i += 1) {
      const contour = contours.get(i);
      let initial;
      try { initial = rectangle(cv, contour); } finally { contour.delete(); }
      const reject = (reason, score) => rejected?.push({
        reason, score,
        mapPolygon: initial.points.map(({ x, y }) => [x, y]),
        mapWidth, mapHeight,
      });
      if (initial.size < 3) { reject("Minimum rectangle side below three pixels"); continue; }
      const score = polygonScore(cv, map, initial.points);
      if (score < 0.6) { reject("Polygon mean below 0.6", score); continue; }
      const floating = cv.matFromArray(4, 1, cv.CV_32FC2, initial.points.flatMap(({ x, y }) => [x, y]));
      let distance;
      try { distance = 1.5 * cv.contourArea(floating) / cv.arcLength(floating, true); }
      finally { floating.delete(); }
      const offset = new Clipper.ClipperOffset();
      offset.AddPath(initial.points.map(({ x, y }) => ({ X: Math.trunc(x), Y: Math.trunc(y) })),
        Clipper.JoinType.jtRound, Clipper.EndType.etClosedPolygon);
      const paths = [];
      offset.Execute(paths, distance);
      if (!paths.length) { reject("Unclip returned no polygon", score); continue; }
      const expanded = cv.matFromArray(paths[0].length, 1, cv.CV_32FC2, paths[0].flatMap(({ X, Y }) => [X, Y]));
      let final;
      try { final = rectangle(cv, expanded); } finally { expanded.delete(); }
      if (final.size < 5) { reject("Expanded rectangle side below five pixels", score); continue; }
      const polygon = final.points.map(({ x, y }) => [
        Math.max(0, Math.min(image.width, Math.min(image.transformedWidth,
          Math.max(0, roundEven(x * image.transformedWidth / mapWidth))) / image.sx - image.margin)),
        Math.max(0, Math.min(image.height, Math.min(image.transformedHeight,
          Math.max(0, roundEven(y * image.transformedHeight / mapHeight))) / image.sy - image.margin)),
      ]);
      const xs = polygon.map(([x]) => x), ys = polygon.map(([, y]) => y);
      const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      if (image.margin && (box[2] - box[0] < 2 || box[3] - box[1] < 2)) {
        reject("Clipped source box side below two pixels", score);
        continue;
      }
      detections.push({ box, polygon, score });
    }
    return detections;
  } finally {
    hierarchy.delete(); contours.delete(); mask.delete(); map.delete();
  }
}
