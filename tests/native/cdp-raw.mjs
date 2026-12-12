// Minimal observation transport for real native WebView2 validation.
// No Playwright initialization, focus/visibility emulation, or synthetic input.
import { EventEmitter } from "node:events";

async function connectTarget(target) {
  const events = new EventEmitter();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let sequence = 0;
  let closed = false;
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id) {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error(`CDP ${item.method}: ${message.error.message}`));
      else item.resolve(message.result ?? {});
    } else if (message.method === "Runtime.consoleAPICalled") {
      const value = message.params.args.map((arg) => typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value) ?? arg.description ?? "").join(" ");
      events.emit("console", { text: () => value, type: () => message.params.type });
    }
    if (message.method) events.emit(message.method, message.params);
  });
  socket.addEventListener("close", () => {
    closed = true;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error("Native CDP target disconnected")); }
    pending.clear();
    events.emit("close");
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error("Native CDP WebSocket open timed out")); }, 5000);
    socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Native CDP WebSocket connection failed")); }, { once: true });
  });
  const page = {
    targetId: target.id,
    url: () => target.url,
    isClosed: () => closed,
    on(name, listener) { events.on(name, listener); return page; },
    off(name, listener) { events.off(name, listener); return page; },
    send(method, params = {}, timeoutMs = 45_000) {
      if (closed) return Promise.reject(new Error("Native CDP target already disconnected"));
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Native CDP ${method} timed out`)); }, timeoutMs);
        pending.set(id, { resolve, reject, timer, method });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    async evaluate(fn, argument) {
      const expression = typeof fn === "string" ? fn : `(${fn.toString()})(${argument === undefined ? "undefined" : JSON.stringify(argument)})`;
      const reply = await page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: false });
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? "Native evaluation failed");
      return reply.result?.value;
    },
    disconnect() { socket.close(); },
  };
  await page.send("Runtime.enable");
  return page;
}

export async function connectRaw(endpointURL) {
  const endpoint = new URL(endpointURL);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) throw new Error("Native CDP must remain loopback-only");
  const version = await fetch(new URL("/json/version", endpoint), { signal: AbortSignal.timeout(5000) }).then((response) => response.json());
  const pages = new Map();
  const browser = {
    version: () => version.Browser ?? "unknown",
    contexts: () => [{ pages: () => [...pages.values()].filter((page) => !page.isClosed()) }],
    async refreshPages() {
      const targets = await fetch(new URL("/json/list", endpoint), { signal: AbortSignal.timeout(5000) }).then((response) => response.json());
      for (const target of targets.filter((item) => item.type === "page" && item.webSocketDebuggerUrl)) {
        if (!pages.has(target.id) || pages.get(target.id).isClosed()) pages.set(target.id, await connectTarget(target));
      }
      return browser.contexts()[0].pages();
    },
    disconnect() { for (const page of pages.values()) page.disconnect(); },
  };
  await browser.refreshPages();
  return browser;
}
