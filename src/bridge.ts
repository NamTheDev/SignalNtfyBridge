import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ACI, chooseContact, contacts, terminal } from "./contacts";
import { basicAuth, publishNtfy } from "./ntfy";
import { onlyAccount, rpc, sendText } from "./signal-rpc";

export const aliasOK = (s: string) => /^[a-z][a-z0-9-]{0,23}$/.test(s) && !s.endsWith("-replies") && !s.startsWith("nambot-");
const dir = () => process.env.SIGNAL_NTFY_ROUTES_DIR ?? join(homedir(), ".config", "signal-ntfy", "routes");
export const topicFor = (alias: string, direction: "in" | "out") => direction === "out" ? alias : alias + "-replies";
const base = () => {
  const url = new URL(process.env.SIGNAL_NTFY_URL ?? "http://127.0.0.1:8080");
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/" ||
      url.search || url.hash || url.username || url.password) throw Error("ntfy must use an authenticated loopback endpoint.");
  return url.href;
};
const endpoint = (alias: string, direction: "in" | "out") => base() + topicFor(alias, direction);
const MAX = 2000;
export type Route = { alias: string; aci: string };

export function loadRoutes(folder = dir()): Route[] {
  try {
    const files = readdirSync(folder, { withFileTypes: true });
    return files.flatMap(file => {
      if (!file.isFile() || !file.name.endsWith(".aci")) return [];
      const alias = file.name.slice(0, -4);
      if (!aliasOK(alias)) return [];
      try {
        const p = join(folder, file.name);
        const stat = lstatSync(p);
        if ((stat.mode & 0o077) || stat.size > 64) return [];
        const aci = readFileSync(p, "utf8").trim();
        return ACI.test(aci) ? [{ alias, aci: aci.toLowerCase() }] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

export async function addRoute(alias: string) {
  if (!aliasOK(alias)) throw Error("Use a short lowercase alias, e.g. friend.");
  const tty = terminal();
  try {
    const account = await onlyAccount(rpc);
    const list = contacts(await rpc("listContacts", { account, allRecipients: true, blocked: false }), account);
    const selected = await chooseContact(tty, list);
    if (!selected) return console.log("Cancelled.");
    const folder = dir();
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!lstatSync(folder).isDirectory()) throw Error("Unexpected routes directory.");
    chmodSync(folder, 0o700);
    try {
      writeFileSync(join(folder, alias + ".aci"), selected.aci + "\n", { mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw Error("This route is already set. No change made.");
      throw Error("Could not save the route.");
    }
    console.log("Route saved.");
  } finally { tty.close(); }
}

export function matchInbound(routes: Route[], sender: string, data: Record<string, unknown>) {
  if (data.groupInfo || data.viewOnce === true || (typeof data.expiresInSeconds === "number" && data.expiresInSeconds > 0)) return [];
  return routes.filter(route => route.aci === sender);
}

export function outboxReader(topic: string, deliver: (text: string) => Promise<void>, now = Date.now) {
  const seen = new Set<string>();
  let pending = 0;
  let queue = Promise.resolve();
  return (line: string) => {
    if (line.length > 16_384) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.event !== "message" || event.topic !== topic ||
        typeof event.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(event.id) ||
        !Number.isSafeInteger(event.time) || Math.abs(now() - event.time * 1000) > 120_000 ||
        seen.has(event.id) || typeof event.message !== "string" || !event.message.trim() ||
        event.message.length > MAX || event.message.includes("\0") || event.message === "triggered" ||
        event.attachment || pending >= 12) return;
    const body: string = event.message;
    if (seen.size >= 2048) { const old = seen.values().next().value; if (old) seen.delete(old); }
    seen.add(event.id);
    pending++;
    queue = queue.then(() => deliver(body)).catch(() => {}).finally(() => { pending--; });
    return queue;
  };
}

export async function sendWithReceipt(send: () => Promise<boolean>, receipt: (alert: {
  title: string; text: string;
}) => Promise<void>) {
  let text: string;
  try {
    if (!await send()) return;
    text = "sent";
  } catch {
    text = "Send not confirmed. Check Signal before retrying.";
  }
  try { await receipt({ title: "[System]", text }); }
  catch { /* A notification failure must never retry or reclassify a Signal send. */ }
}

async function follow(route: Route, auth: string, stop: AbortSignal) {
  const topic = topicFor(route.alias, "out");
  const handle = outboxReader(topic, async text => {
    await sendWithReceipt(async () => {
      if (stop.aborted) return false;
      const account = await onlyAccount(rpc);
      if (stop.aborted || account === route.aci) return false;
      await sendText(rpc, account, text, route.aci);
      return true;
    }, alert => publishNtfy(endpoint(route.alias, "in"), auth, alert));
  });
  while (!stop.aborted) {
    const controller = new AbortController();
    let deadline = setTimeout(() => controller.abort(), 75_000);
    try {
      const r = await fetch(endpoint(route.alias, "out") + "/json", {
        headers: { Authorization: basicAuth(auth) },
        redirect: "error", signal: AbortSignal.any([stop, controller.signal]),
      });
      if (!r.ok || !r.body) { await r.body?.cancel(); throw Error("Outbox unavailable."); }
      const reader = r.body.getReader(), decoder = new TextDecoder();
      let line = "";
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          clearTimeout(deadline);
          deadline = setTimeout(() => controller.abort(), 75_000);
          line += decoder.decode(chunk.value, { stream: true });
          for (let end = line.indexOf("\n"); end !== -1; end = line.indexOf("\n")) {
            void handle(line.slice(0, end));
            line = line.slice(end + 1);
          }
          if (line.length > 16_384) break;
        }
      } finally { await reader.cancel().catch(() => {}); }
    } catch { /* Reconnect without replaying cached messages. */ }
    finally { clearTimeout(deadline); controller.abort(); }
    if (!stop.aborted) await Bun.sleep(3500);
  }
}

export function startBridge(auth: string) {
  base();
  basicAuth(auth);
  let routes: Route[] = [];
  const watchers = new Map<string, { aci: string; controller: AbortController }>();
  function refresh() {
    routes = loadRoutes();
    for (const [alias, w] of watchers) {
      if (!routes.some(route => route.alias === alias && route.aci === w.aci)) {
        w.controller.abort();
        watchers.delete(alias);
      }
    }
    for (const route of routes) if (!watchers.has(route.alias)) {
      const controller = new AbortController();
      watchers.set(route.alias, { aci: route.aci, controller });
      void follow(route, auth, controller.signal);
    }
  }
  refresh();
  setInterval(refresh, 4000).unref();
  return (sender: string, data: Record<string, unknown>, alert: { key: string; title: string; text: string }) => {
    for (const route of matchInbound(routes, sender, data)) {
      void publishNtfy(endpoint(route.alias, "in"), auth, alert).catch(() => {});
    }
  };
}
