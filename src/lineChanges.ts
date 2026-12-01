// The changed lines between two texts, for a Local Tool Approval of `write_file` on an existing file.
// Each group starts with "@@ 原本第 N 行 @@". A removed line starts with "-" and an added line with "+".

const MAX_TABLE = 4_000_000;

function lines(text: string): string[] {
  const all = text.replace(/\r\n/g, "\n").split("\n");
  if (all.length > 1 && all[all.length - 1] === "") all.pop();
  return all;
}

type Step = { kind: "same" | "removed" | "added"; text: string };

/** The steps from `a` to `b` by the longest common subsequence. A table too large becomes one replace. */
function steps(a: string[], b: string[]): Step[] {
  if (a.length * b.length > MAX_TABLE) {
    return [...a.map(text => ({ kind: "removed" as const, text })), ...b.map(text => ({ kind: "added" as const, text }))];
  }
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const out: Step[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: "same", text: a[i]! }); i++; j++; }
    else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) out.push({ kind: "removed", text: a[i++]! });
    else out.push({ kind: "added", text: b[j++]! });
  }
  while (i < a.length) out.push({ kind: "removed", text: a[i++]! });
  while (j < b.length) out.push({ kind: "added", text: b[j++]! });
  return out;
}

export function lineChanges(before: string, after: string): string {
  const a = lines(before), b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const middle = steps(a.slice(start, endA), b.slice(start, endB));
  const out: string[] = [];
  let oldLine = start + 1;
  let inGroup = false;
  for (const step of middle) {
    if (step.kind === "same") { inGroup = false; oldLine++; continue; }
    if (!inGroup) { out.push(`@@ 原本第 ${oldLine} 行 @@`); inGroup = true; }
    out.push(`${step.kind === "removed" ? "-" : "+"}${step.text}`);
    if (step.kind === "removed") oldLine++;
  }
  if (out.length === 0) return before === after ? "（內容沒有改變）" : "（只改了換行符號）";
  return out.join("\n");
}
