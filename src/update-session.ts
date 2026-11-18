const KEY = "fde:update-resume";
export type UpdateResume = { input: string; quote: string; lectureId: string; capture: boolean; at: number };
export function readUpdateResume(): UpdateResume | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(KEY) || "null");
    return value && Date.now() - value.at < 120000 && typeof value.input === "string" && typeof value.quote === "string" && typeof value.lectureId === "string" && typeof value.capture === "boolean" ? value : null;
  } catch { return null; }
}
export function saveUpdateResume(value: Omit<UpdateResume, "at">) {
  sessionStorage.setItem(KEY, JSON.stringify({ ...value, at: Date.now() }));
}
export function clearUpdateResume() { sessionStorage.removeItem(KEY); }
export function connectionError(error: unknown) {
  return error instanceof TypeError || (typeof error === "object" && error !== null && "status" in error && [409, 503].includes(Number(error.status)));
}
