/** A time as people say it: "04:10", with the day in front when it is not today, as in "Thu 04:10". */
export function clock(ms: number, now = Date.now()): string {
  const at = new Date(ms);
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.toLocaleDateString("en-GB", { weekday: "short" })} ${time}`;
}
