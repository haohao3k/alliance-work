/** Shapes of credentials Alliance can meet in harness output. Anything matching is replaced before text is logged or returned. */
const SECRET = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /ya29\.[A-Za-z0-9_-]{8,}/g,
  /\b1\/\/[A-Za-z0-9_-]{16,}/g,
  /\b(?:rt|at|sk|pk)[-_][A-Za-z0-9_-]{24,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /(?:refresh|access|id)_token["':=\s]+[A-Za-z0-9._~+/=-]{12,}/gi,
];
export function redact(text: string) {
  return SECRET.reduce((value, pattern) => value.replace(pattern, "[redacted]"), text);
}
/** True when `text` still looks like it carries a credential (used by tests and as a last check before returning text). */
export const looksSecret = (text: string) =>
  SECRET.some((pattern) => new RegExp(pattern.source, pattern.flags.replace("g", "")).test(text));
