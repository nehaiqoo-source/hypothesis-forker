/** Round to cents, nudged by EPSILON so 1.005 rounds up. */
export function round2(x) {
  return Math.round((x + Number.EPSILON) * 100) / 100;
}

export function sum(values) {
  return round2(values.reduce((a, b) => a + b, 0));
}
