/** Gives `shown` the attributes of `next`, touching only those that differ. */
function takeAttributes(shown: Element, next: Element): void {
  for (const { name } of [...shown.attributes]) if (!next.hasAttribute(name)) shown.removeAttribute(name);
  for (const { name, value } of [...next.attributes]) if (shown.getAttribute(name) !== value) shown.setAttribute(name, value);
}

/**
 * Makes `shown` read as `next` does and leaves all in it that reads the same where it is, so that a video in it plays on
 * and a button in it keeps the focus. An element with a `data-part` is gone into when the one shown has the same; any
 * other is taken as a whole. What stays keeps its listeners, so what those act on must show in the element or its part.
 */
export function updateParts(shown: Element, next: Element): void {
  takeAttributes(shown, next);
  let at = shown.firstElementChild;
  const dropUntil = (end: Element | null) => {
    while (at !== end) {
      const gone = at!;
      at = gone.nextElementSibling;
      gone.remove();
    }
  };
  for (const node of [...next.children]) {
    const part = node.getAttribute("data-part");
    let same = at;
    while (same && !(part === null ? same.isEqualNode(node) : same.getAttribute("data-part") === part)) same = same.nextElementSibling;
    if (!same) {
      shown.insertBefore(node, at);
      continue;
    }
    dropUntil(same);
    at = same.nextElementSibling;
    if (part !== null && !same.isEqualNode(node)) updateParts(same, node);
  }
  dropUntil(null);
}
