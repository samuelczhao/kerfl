import { PROPOSAL_LIFETIME_MS, type Engine } from "./engine.ts";
import { saysBlocked } from "./finish-line.ts";
import { endsWithQuestion } from "./morning-report.ts";
import { saysFinished } from "./reports.ts";
import type { Store } from "./store.ts";
import type { Session } from "./types.ts";

/**
 * How long nothing has happened in a finished sub-session before KerfL archives it. A lead often sends findings back
 * within the hour, and the user looks in the morning at what was done in the evening. After a whole day neither is likely.
 */
export const TIDY_AFTER_MS = 24 * 60 * 60 * 1000;
/** How often the app looks for sub-sessions to archive. */
export const TIDY_EVERY_MS = 10 * 60 * 1000;

/** What tidying asks the engine about a session as it is now. */
export type TidyEngine = Pick<Engine, "activity" | "hasTerminal" | "hasMessagesWaiting" | "wakeUps" | "shell" | "notifyChanged" | "removeFolders">;

/** Whether nothing runs in the session, nothing is about to, and nobody did anything there in the last day. */
function isQuiet(store: Store, engine: TidyEngine, { id }: Session, now: number): boolean {
  if (engine.activity(id) !== "idle" || engine.hasTerminal(id) || engine.hasMessagesWaiting(id) || engine.wakeUps(id).length > 0) return false;
  return now - store.lastActivityAt(id) >= TIDY_AFTER_MS && (engine.shell?.read(id, 1) ?? null) === null;
}

/**
 * Whether a sub-session's work is done, its lead has had the report for a day, and nothing it said waits for an answer.
 * One that ended short of its finish line, or with its review not passed, still waits for its lead to deal with that.
 */
function isDone(store: Store, { id, parentId, finishLine, review, broughtBackAt }: Session, now: number): boolean {
  if ((finishLine && finishLine.state !== "met") || (review && review.state !== "passed")) return false;
  const said = store.lastSaid(id);
  if (said?.role !== "assistant" || saysBlocked(said.text) || endsWithQuestion(said.text)) return false;
  if (store.getTodos(id).some((item) => item.status === "needs_user")) return false;
  // A macOS permission that is missing stands on its list as well, and only a session that is not archived hears when it works.
  if (store.listPermissionNotices().some(({ sessions }) => sessions.some((session) => session.id === id))) return false;

  // The report is in the lead's conversation once it was given to its agent. What was said here since was not reported.
  const report = store.lastNoteAbout(parentId!, id);
  if (!report || !saysFinished(report.text, id) || report.createdAt < said.createdAt || now - report.createdAt < TIDY_AFTER_MS) return false;
  // Whoever brought it back wants it in the list, until it has done more work.
  if (broughtBackAt !== null && broughtBackAt > report.createdAt) return false;

  const asked = Math.max(store.lastMessage(id, "user")?.seq ?? 0, store.lastMessage(id, "note")?.seq ?? 0);
  return !store.listItems(id).some((item) => {
    if (item.kind === "proposal") return item.status === "open" && now - item.createdAt < PROPOSAL_LIFETIME_MS;
    return item.kind === "next_step" && item.ask !== null && item.afterSeq >= asked;
  });
}

/**
 * Archives the sub-sessions whose work is over, so that a lead's list holds only what is still of use. Each goes with
 * its own sub-sessions that are still open, and only when the work of all of them is over. Archiving takes a session out
 * of the list, and removes its worktree folder where no work is lost by it: its conversation, its unmerged
 * branch and uncommitted changes stay, and a message brings it back. `now` is in ms.
 */
export function tidySubSessions(store: Store, engine: TidyEngine, now = Date.now()): void {
  const over = (session: Session) => isQuiet(store, engine, session, now) && (session.reviewOf !== null || isDone(store, session, now));
  let tidied = false;
  for (const { id, parentId, reviewOf, updatedAt } of store.listSessions()) {
    const session = parentId && !reviewOf && now - updatedAt >= TIDY_AFTER_MS ? store.getSession(id) : null;
    // It may have gone with its own lead a moment ago.
    if (!session || session.archivedAt !== null) continue;
    const family = [session, ...store.listDescendants(id).filter((member) => member.archivedAt === null)];
    if (!family.every(over)) continue;
    store.setArchived(family.map((member) => member.id), now);
    void engine.removeFolders(family);
    tidied = true;
  }
  if (tidied) engine.notifyChanged();
}
