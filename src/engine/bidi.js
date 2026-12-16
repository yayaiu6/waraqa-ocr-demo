const MIRROR = new Map(Object.entries({
  "(": ")", ")": "(", "[": "]", "]": "[", "{": "}", "}": "{",
  "<": ">", ">": "<", "«": "»", "»": "«", "‹": "›", "›": "‹",
}));

const strongType = (char) => {
  if (/[٠-٩۰-۹]/u.test(char)) return "AN";
  if (/[\u0600-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/u.test(char)) return "R";
  if (/[A-Za-z]/.test(char)) return "L";
  if (/[0-9]/.test(char)) return "EN";
  return "N";
};

export function logicalFromVisual(visual) {
  if (![...visual].some((char) => strongType(char) === "R")) return visual;
  const chars = [...visual];
  const runs = [];
  let current = [];
  let currentType;
  for (const char of chars) {
    const type = strongType(char);
    if (type === "L" || type === "EN") {
      if (current.length && currentType !== "L") {
        runs.push({ type: currentType, text: current.join("") });
        current = [];
      }
      currentType = "L";
      current.push(char);
    } else if (type === "AN") {
      if (current.length && currentType !== "AN") {
        runs.push({ type: currentType, text: current.join("") });
        current = [];
      }
      currentType = "AN";
      current.push(char);
    } else {
      if (current.length && currentType !== "R") {
        runs.push({ type: currentType, text: current.join("") });
        current = [];
      }
      currentType = "R";
      current.push(char);
    }
  }
  if (current.length) runs.push({ type: currentType, text: current.join("") });
  return runs.reverse().map((run) => {
    if (run.type === "L" || run.type === "AN") return run.text;
    return [...run.text].reverse().map((char) => MIRROR.get(char) ?? char).join("");
  }).join("");
}
