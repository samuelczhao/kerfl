import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

export interface TerminalView {
  focus(): void;
  /** Stops showing the terminal. The program in it keeps running on the server. */
  dispose(): void;
}

const THEME = {
  background: "#1b1a18",
  foreground: "#edece7",
  cursor: "#edece7",
  cursorAccent: "#1b1a18",
  selectionBackground: "#4a4841",
};

/**
 * Shows a session's terminal in `host`: the vendor's app on its conversation (`terminal`), or the user's own
 * shell (`shell`), started there if it is not running yet. `ended` is called once, with a message when the
 * terminal could not be opened or the connection was lost.
 */
export function mountTerminal(
  host: HTMLElement,
  sessionId: string,
  ended: (problem: string | null) => void,
  kind: "terminal" | "shell" = "terminal",
): TerminalView {
  const terminal = new Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: 13,
    scrollback: 10_000,
    macOptionIsMeta: true,
    theme: THEME,
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);
  fit.fit();

  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${scheme}://${location.host}/api/sessions/${sessionId}/${kind}?cols=${terminal.cols}&rows=${terminal.rows}`);
  socket.binaryType = "arraybuffer";
  let done = false;
  const finish = (problem: string | null) => {
    if (done) return;
    done = true;
    ended(problem);
  };
  const send = (message: { type: "input"; data: string } | { type: "resize"; cols: number; rows: number }) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  socket.onmessage = (event) => {
    if (typeof event.data !== "string") {
      terminal.write(new Uint8Array(event.data as ArrayBuffer));
      return;
    }
    const message = JSON.parse(event.data) as { type: string; message?: string };
    if (message.type === "exit") finish(null);
    if (message.type === "error") finish(message.message ?? "The terminal could not be opened.");
  };
  socket.onclose = () => finish("The connection to the terminal was lost.");
  terminal.onData((data) => send({ type: "input", data }));
  terminal.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));
  const observer = new ResizeObserver(() => fit.fit());
  observer.observe(host);

  return {
    focus: () => terminal.focus(),
    dispose() {
      done = true;
      observer.disconnect();
      socket.close();
      terminal.dispose();
    },
  };
}
