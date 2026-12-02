export type Notice = { source: string; text?: string | null };
export const noticeKey = (notice: Notice) => `${notice.source}:${notice.text}`;
export function visibleNotice(notices: Notice[], dismissed: Set<string>) {
  return notices.find(notice => notice.source !== "translation" && notice.source !== "translator" && notice.text && !dismissed.has(noticeKey(notice)));
}
export function retainDismissed(notices: Notice[], dismissed: Set<string>) {
  const active = new Set(notices.filter(notice => notice.text).map(noticeKey));
  const retained = new Set([...dismissed].filter(key => active.has(key)));
  return retained.size === dismissed.size ? dismissed : retained;
}
