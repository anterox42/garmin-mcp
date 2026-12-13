export interface Summary {
  n: number;
  mean: number;
  /** Sample standard deviation (n - 1). 0 when n < 2. */
  sd: number;
}

export function isNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function summarize(values: ReadonlyArray<number | null | undefined>): Summary | null {
  const xs = values.filter(isNum);
  if (xs.length === 0) return null;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const variance = xs.length < 2 ? 0 : xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1);
  return { n: xs.length, mean, sd: Math.sqrt(variance) };
}

/** z-score, or null when there is no spread to measure against. */
export function zScore(value: number, summary: Summary): number | null {
  if (summary.n < 2 || summary.sd === 0) return null;
  return (value - summary.mean) / summary.sd;
}

export function round(value: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function roundOrNull(value: number | null | undefined, digits = 1): number | null {
  return isNum(value) ? round(value, digits) : null;
}
