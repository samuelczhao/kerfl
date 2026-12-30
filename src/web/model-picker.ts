import { clock } from "../server/clock.ts";
import type { GatewayModel, ModelList } from "../server/model-list.ts";
import { el } from "./elements.ts";
import { byCompany, compactTokens, matches, priceWords, shortContextWords } from "./model-words.ts";

/** An entry of the account itself, such as its default. */
export interface OwnEntry {
  /** What is picked with it. */
  value: string;
  label: string;
  /** The model that runs under it, by the gateway's id, or null when that is not known. */
  id: string | null;
}

/** What the menu is opened with. */
export interface PickerView {
  /** What the pick is for. The menu closes when that is no longer what the user sees. */
  of: string;
  accountId: string;
  /** What the gateway is called, such as "openrouter.ai". */
  gateway: string;
  own: OwnEntry[];
  picked: string;
}

export interface PickerActions {
  view(): PickerView | null;
  /** Gets the gateway's models from the engine, and has the gateway asked anew with `again`. */
  read(accountId: string, again: boolean): Promise<ModelList>;
  pick(value: string): void;
  /** Asks for a name that is not listed. `typed` is what the user has in the search box. */
  other(typed: string): void;
}

const WIDTH = 620;
const HEIGHT = 480;
/** The least room between the menu and its button, and between the menu and the window's edge. */
const GAP = 6;
const EDGE = 8;
/** How many entries Page Up and Page Down go past. */
const PAGE = 10;

/** The last list of each account, shown at once when a menu opens while the engine is asked whether there is a newer one. */
const known = new Map<string, ModelList>();
let made = 0;

/** The menu of a gateway's models, with a search box, that a button opens in place of a plain menu. */
export class ModelPicker {
  private readonly menu = el("div", "model-menu");
  private readonly search = el("input", "model-search");
  private readonly heads = el("div", "model-heads");
  private readonly list = el("div", "model-list");
  private readonly says = el("span", "model-says");
  private readonly again = el("button", "link-button");
  private readonly name = `model-menu-${++made}`;
  private view: PickerView | null = null;
  /** Set while the engine is asked: for the list it has, or to have the gateway asked again. */
  private reading: "kept" | "again" | null = null;
  /** Counts the questions to the engine, of which only the answer to the last is shown. */
  private reads = 0;
  /** The entries on screen in order, by what each picks; null is "Other…". */
  private rows: { value: string | null; row: HTMLElement }[] = [];
  private active = 0;

  constructor(
    private readonly button: HTMLButtonElement,
    private readonly actions: PickerActions,
  ) {
    const { menu, search, heads, list, says, again } = this;
    // In the top layer, or else a dialog's edge would cut it off. Inside that dialog, or else nothing in it could be clicked.
    menu.popover = "manual";
    menu.role = "dialog";
    Object.assign(search, { type: "text", spellcheck: false, autocomplete: "off", role: "combobox", ariaLabel: "Search models", ariaExpanded: "true", ariaAutoComplete: "list" });
    list.id = `${this.name}-list`;
    list.role = "listbox";
    list.ariaLabel = "Models";
    search.setAttribute("aria-controls", list.id);
    again.type = "button";
    says.role = "status";
    heads.ariaHidden = "true";
    heads.title = "Prices are in dollars, for a million tokens the model reads (in) and writes (out).";
    heads.append(...["Model", "Context", "In per 1M", "Out per 1M"].map((text) => el("span", undefined, text)));
    const foot = el("div", "model-foot");
    foot.append(says, again);
    menu.append(search, heads, list, foot);
    const dialog = button.closest("dialog");
    (dialog ?? document.body).append(menu);

    button.ariaHasPopup = "dialog";
    button.ariaExpanded = "false";
    button.addEventListener("click", () => (this.view ? this.close() : this.open()));
    dialog?.addEventListener("close", () => this.close(false));
    search.addEventListener("input", () => this.narrow());
    search.addEventListener("keydown", (event) => this.key(event));
    menu.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      // Escape would also close the dialog, or stop the turn that runs behind the menu. Tab would skip the button in
      // WebKit, unless the user has set Safari otherwise, and leave the menu open without the keys.
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") this.close();
      else (document.activeElement === search ? again : search).focus();
    });
    /** The button with its label, where a click opens the menu and closes it again. */
    const anchor = button.closest("label") ?? button;
    menu.addEventListener("focusout", ({ relatedTarget: to }) => {
      if (to instanceof Node && !menu.contains(to) && !anchor.contains(to)) this.close(false);
    });
    // Pressing the button would move the focus, in WebKit to the dialog around it. The menu would close for that, and the
    // click that follows would open it again.
    anchor.addEventListener("mousedown", (event) => this.view && event.preventDefault());
    // The search box keeps the focus, so that the keys go on working after a click elsewhere in the menu. WebKit gives a
    // clicked button no focus but takes it away from the search box, which would close the menu.
    menu.addEventListener("mousedown", (event) => event.target !== search && event.preventDefault());
    again.addEventListener("click", () => {
      // The button is switched off while the gateway is asked, and would take the focus with it.
      search.focus();
      void this.read(true);
    });
    document.addEventListener("pointerdown", ({ target }) => {
      if (this.view && target instanceof Node && !menu.contains(target) && !anchor.contains(target)) this.close(false);
    });
    window.addEventListener("resize", () => this.place());
  }

  /** What the open menu picks for, or null while it is closed. */
  get openFor(): string | null {
    return this.view?.of ?? null;
  }

  close(refocus = true): void {
    if (!this.view) return;
    this.view = null;
    this.menu.hidePopover();
    this.button.ariaExpanded = "false";
    if (refocus) this.button.focus();
  }

  private open(): void {
    this.view = this.actions.view();
    if (!this.view) return;
    this.search.value = "";
    this.menu.ariaLabel = `Models of ${this.view.gateway}`;
    this.button.ariaExpanded = "true";
    this.menu.showPopover();
    this.search.focus();
    void this.read(false);
    this.startOver();
  }

  /** Goes back to the top, on the entry that is picked now, so that Return by itself changes nothing. */
  private startOver(): void {
    this.activate(Math.max(0, this.rows.findIndex(({ value }) => value === this.view!.picked)));
    this.list.scrollTop = 0;
  }

  private async read(again: boolean): Promise<void> {
    const view = this.view!;
    const turn = ++this.reads;
    this.reading = again ? "again" : "kept";
    this.draw();
    const answer = await this.actions.read(view.accountId, again).catch((error): ModelList => {
      const before = known.get(view.accountId) ?? { models: [], readAt: null, contextLimit: null };
      return { ...before, problem: `KerfL's engine did not answer (${error instanceof Error ? error.message : error})` };
    });
    known.set(view.accountId, answer);
    // Closed meanwhile, or opened again, which reads for itself.
    if (this.view !== view || this.reads !== turn) return;
    this.reading = null;
    this.draw();
    // What was typed before the list came fitted nothing until now, so that "Other…" was all there was to pick.
    if (this.rows[this.active]!.value === null && this.search.value.trim()) this.narrow();
  }

  /** Shows what fits what the user typed, with the first of it ready to be picked. */
  private narrow(): void {
    this.draw();
    if (!this.search.value.trim()) return this.startOver();
    this.activate(0);
    this.list.scrollTop = 0;
  }

  /** Draws the entries anew. The one ready to be picked stays so while it is there. */
  private draw(): void {
    const view = this.view!;
    const { models, contextLimit } = known.get(view.accountId) ?? { models: [], contextLimit: null };
    const typed = this.search.value.trim();
    const before = this.rows[this.active]?.value;
    const byId = new Map(models.map((model) => [model.id, model]));
    this.rows = [];

    const own = view.own.filter(({ label, id }) => matches(typed, label, byId.get(id ?? "")?.name ?? ""));
    const ownIds = new Set(view.own.map(({ id }) => id));
    const rest = models.filter(({ id, name }) => !ownIds.has(id) && matches(typed, id, name));
    const ownRows = own.map(({ value, label, id }) => {
      const model = byId.get(id ?? "");
      const unlisted = id !== null && !model && models.length > 0;
      return this.row(value, label, model, unlisted ? `Not among the models ${view.gateway} lists with tools` : model ? shortContextWords(model, contextLimit) : null);
    });
    const groups = [
      ...(ownRows.length > 0 ? [this.group("On this account", ownRows)] : []),
      ...byCompany(rest).map(({ title, models }) => this.group(title, models.map((model) => this.row(model.id, model.id, model, shortContextWords(model, contextLimit))))),
    ];
    const other = this.row(null, "Other…");
    other.classList.add("model-other");
    this.list.replaceChildren(...groups, ...(this.rows.length === 1 ? [el("div", "model-none", "No model matches.")] : []), other);
    this.activate(Math.max(0, this.rows.findIndex(({ value }) => value === before)));

    const listed = new Set(own.flatMap(({ id }) => (id !== null && byId.has(id) ? [id] : []))).size + rest.length;
    this.sayMore(typed ? listed : null);
    this.place();
  }

  /** Says under the entries what the list is, or why there is none. `listed` is how many models are left of it, once narrowed. */
  private sayMore(listed: number | null): void {
    const { gateway, accountId } = this.view!;
    const { models, readAt, problem } = known.get(accountId) ?? { models: [], readAt: null, problem: null };
    this.heads.hidden = models.length === 0;
    const asking = this.reading === "again" || (this.reading !== null && models.length === 0);
    const count = listed === null ? `${models.length} models take tools` : `${listed} of ${models.length} models that take tools`;
    this.search.placeholder = models.length > 0 ? `Search the models of ${gateway}` : "Search";
    this.says.textContent = asking
      ? `Asking ${gateway} for its models…`
      : models.length === 0
        ? `The models of ${gateway} could not be listed: ${problem}. Other… takes any name.`
        : problem
          ? `${count}. This list is from ${clock(readAt!)}; a newer one could not be had: ${problem}.`
          : `${count}. Read at ${clock(readAt!)}.`;
    this.says.classList.toggle("trouble", problem !== null && !asking);
    this.again.textContent = models.length === 0 ? "Try again" : "Read again";
    this.again.disabled = asking;
  }

  private group(title: string, rows: HTMLElement[]): HTMLElement {
    const group = el("div", "model-group");
    group.role = "group";
    group.ariaLabel = title;
    const heading = el("div", "model-company", title);
    heading.ariaHidden = "true";
    group.append(heading, ...rows);
    return group;
  }

  private row(value: string | null, label: string, model?: GatewayModel, remark: string | null = null): HTMLElement {
    const index = this.rows.length;
    const row = el("div", "model-row");
    row.id = `${this.name}-${index}`;
    row.role = "option";
    const picked = value === this.view!.picked;
    row.ariaSelected = String(picked);
    row.classList.toggle("picked", picked);
    const name = el("span", "model-id", label);
    row.append(name);
    if (model) {
      const [context, priceIn, priceOut] = [model.context === null ? "–" : compactTokens(model.context), priceWords(model.priceIn), priceWords(model.priceOut)];
      row.append(...[context, priceIn, priceOut].map((text) => el("span", "model-fact", text)));
      row.title = model.name;
      row.ariaLabel = [label, `context ${context}`, `${priceIn} in and ${priceOut} out per million tokens`, remark].filter(Boolean).join(", ");
    }
    if (remark) row.append(el("span", "model-remark", remark));
    row.addEventListener("mousemove", () => this.active !== index && this.activate(index, false));
    row.addEventListener("click", () => this.pick(value));
    this.rows.push({ value, row });
    return row;
  }

  private activate(index: number, scroll = true): void {
    this.rows[this.active]?.row.classList.remove("active");
    this.active = index;
    const row = this.rows[index]!.row;
    row.classList.add("active");
    this.search.setAttribute("aria-activedescendant", row.id);
    if (scroll) row.scrollIntoView({ block: "nearest" });
  }

  private pick(value: string | null): void {
    const typed = this.search.value.trim();
    this.close();
    if (value === null) this.actions.other(typed);
    else this.actions.pick(value);
  }

  private key(event: KeyboardEvent): void {
    // Return and the arrows then belong to the input method that is composing a word.
    if (event.isComposing) return;
    const last = this.rows.length - 1;
    const to: Record<string, number> = {
      ArrowDown: this.active === last ? 0 : this.active + 1,
      ArrowUp: this.active === 0 ? last : this.active - 1,
      PageDown: Math.min(last, this.active + PAGE),
      PageUp: Math.max(0, this.active - PAGE),
    };
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (plain && event.key in to) this.activate(to[event.key]!);
    else if (plain && event.key === "Enter") this.pick(this.rows[this.active]!.value);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  /** Puts the menu above or below its button, where there is more room, and within the window. */
  private place(): void {
    if (!this.view) return;
    const at = this.button.getBoundingClientRect();
    const [above, below] = [at.top - GAP - EDGE, innerHeight - at.bottom - GAP - EDGE];
    const width = Math.min(WIDTH, innerWidth - 2 * EDGE);
    const height = Math.min(HEIGHT, Math.max(above, below));
    // With a list it keeps its height, so that the search box stays where it is while the entries get fewer.
    const isLong = this.reading !== null || known.get(this.view.accountId)!.models.length > 0;
    Object.assign(this.menu.style, {
      width: `${width}px`,
      left: `${Math.max(EDGE, Math.min(at.left, innerWidth - width - EDGE))}px`,
      top: below >= above ? `${at.bottom + GAP}px` : "auto",
      bottom: below >= above ? "auto" : `${innerHeight - at.top + GAP}px`,
      height: isLong ? `${height}px` : "auto",
      maxHeight: `${height}px`,
    });
  }
}
