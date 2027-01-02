/** Only repository-relative paths can name a source artifact. Never read them. */
export function sourcePath(input: unknown): string | undefined {
  if (typeof input !== "string" || input.length > 1024) return;
  const value = input.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!value || value.trim() !== value || /[:?#%\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)) return;
  if (value.split("/").some(segment => !segment || segment === "." || segment === ".." ||
    segment.toLowerCase() === ".git" || /[. ]$/.test(segment))) return;
  try { encodeURIComponent(value); } catch { return; }
  return value;
}
