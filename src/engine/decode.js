export function decodeCtc(flatLogits, timeSteps, classCount, alphabet) {
  let previous = 0;
  let text = "";
  let confidenceTotal = 0;
  let characterCount = 0;
  let characterPeak = 0;
  for (let t = 0; t < timeSteps; t += 1) {
    const offset = t * classCount;
    let bestClass = 0;
    let best = -Infinity;
    for (let c = 0; c < classCount; c += 1) {
      const score = flatLogits[offset + c];
      if (score > best) {
        best = score;
        bestClass = c;
      }
    }
    if (bestClass !== previous) {
      confidenceTotal += characterPeak;
      characterPeak = 0;
      if (bestClass > 0) {
        text += alphabet[bestClass - 1] ?? "";
        characterCount += 1;
      }
    }
    if (bestClass > 0) characterPeak = Math.max(characterPeak, Math.exp(best));
    previous = bestClass;
  }
  return { text, confidence: characterCount ? (confidenceTotal + characterPeak) / characterCount : 0 };
}
