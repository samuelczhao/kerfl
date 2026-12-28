import type { CardRecord } from "../server/cards.ts";
import { duration } from "../server/clock.ts";
import type { FolderStatus } from "../server/git.ts";
import type { ReportGroup } from "../server/morning-report.ts";

/** The report's groups in the order it shows them, with their headings. */
export const GROUP_TITLES: Record<ReportGroup, string> = { needs_you: "Needs you", stuck: "Stuck", finished: "Finished", working: "Still working" };

const COUNT_WORDS: Record<ReportGroup, (count: number) => string> = {
  needs_you: (count) => `${count} ${count === 1 ? "needs" : "need"} you`,
  stuck: (count) => `${count} stuck`,
  finished: (count) => `${count} finished`,
  working: (count) => `${count} still working`,
};

const many = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The whole report in a line, such as "2 need you, 1 stuck, 3 finished". */
export function countWords(groups: ReportGroup[]): string {
  return (Object.keys(GROUP_TITLES) as ReportGroup[])
    .map((group) => ({ group, count: groups.filter((each) => each === group).length }))
    .filter(({ count }) => count > 0)
    .map(({ group, count }) => COUNT_WORDS[group](count))
    .join(", ");
}

/** What git says about the work in a session's folder, or an empty string when there is nothing to say. */
export function folderWords(folder: FolderStatus | null): string {
  if (!folder) return "";
  const { base, filesChanged } = folder;
  const commits = base && base.ahead > 0 ? `${many(base.ahead, "commit")} ahead of ${base.name}` : base && base.commits > 0 ? `${many(base.commits, "commit")}, all in ${base.name}` : "";
  return [commits, filesChanged > 0 ? `${many(filesChanged, "file")} not committed` : ""].filter(Boolean).join(", ");
}

/** The accounts a session's replies came from, in order: "on Work", or "switched from Work to Home". */
export function accountWords(labels: string[]): string {
  const [first, ...later] = labels;
  if (!first) return "";
  return later.length === 0 ? `on ${first}` : `switched from ${first} to ${later.join(", then ")}`;
}

/** How a card that is over ended, and after how long. */
export function cardWords({ askedAt, endedAt, ending }: CardRecord): string {
  const waited = duration(endedAt! - askedAt);
  if (ending === "refused") return `You said no after ${waited}.`;
  if (ending === "ran_out") return `Not allowed: nobody answered in ${waited}.`;
  if (ending === "cut_off") return "Never answered: KerfL restarted.";
  if (ending === "stopped") return `Never answered: the session was stopped after ${waited}.`;
  if (ending === "withdrawn") return `Never answered: the agent stopped waiting after ${waited}.`;
  return `You answered after ${waited}.`;
}

/** A time in ms as the value of a `datetime-local` field, in the user's own time zone. */
export function fieldTime(ms: number): string {
  const at = new Date(ms);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}`;
}
