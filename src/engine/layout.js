// RT-DETRv2 postprocessing from Waraqa 0.1.2's regions_from_outputs.
export function layoutRegions(logits, boxes, labels, width, height, padX = 0, padY = 0, scale = 1, threshold = 0.3) {
  const scores = Array.from(logits, (logit, index) => ({ index, score: 1 / (1 + Math.exp(-logit)) }));
  scores.sort((a, b) => b.score - a.score);
  return scores.slice(0, boxes.length / 4).filter(({ score }) => score > threshold).map(({ index, score }) => {
    const offset = Math.floor(index / labels.length) * 4;
    const [cx, cy, w, h] = boxes.subarray(offset, offset + 4);
    return {
      label: labels[index % labels.length],
      box: [
        ((cx - w / 2) * width - padX) / scale,
        ((cy - h / 2) * height - padY) / scale,
        ((cx + w / 2) * width - padX) / scale,
        ((cy + h / 2) * height - padY) / scale,
      ],
      score,
    };
  });
}
