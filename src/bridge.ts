import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ACI, chooseContact, contacts, terminal } from "./contacts";
import { basicAuth, publishNtfy, type Alert } from "./ntfy";
import { onlyAccount, rpc, sendText } from "./signal-rpc";

export const aliasOK = (s: string) => /^[a-z][a-z0-9-]{0,23}$/.test(s) && !s.endsWith("-replies") && !s.startsWith("nambot-");
const dir = () => process.env.SIGNAL_NTFY_ROUTES_DIR ?? join(homedir(), ".config", "signal-ntfy", "routes");
export const topicFor = (alias: string, direction: "in" | "out", single = false) => direction === "out" || single ? alias : alias + "-replies";
const base = () => {
  const url = new URL(process.env.SIGNAL_NTFY_URL ?? "http://127.0.0.1:8080");
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/" ||
      url.search || url.hash || url.username || url.password) throw Error("ntfy must use an authenticated loopback endpoint.");
  return url.href;
};
const endpoint = (alias: string, direction: "in" | "out", single = false) => base() + topicFor(alias, direction, single);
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

export function routesForSender(routes: Route[], sender: string) {
  return routes.filter(route => route.aci === sender);
}

export function outboxReader(topic: string, deliver: (text: string) => Promise<void>, now = Date.now, single = false,
  removePlaceholder?: (id: string) => Promise<void>) {
  const seen = new Set<string>();
  let pending = 0;
  let queue = Promise.resolve();
  return (line: string) => {
    if (line.length > 16_384) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    // The marker is bridge metadata, not the sender's visible name. In shared
    // topics, a title also blocks relaying if a server ever drops the marker.
    if (typeof event?.sequence_id === "string" && event.sequence_id.startsWith("relay-")) return;
    if (single && typeof event?.title === "string" && event.title.trim()) return;
    if (event?.event !== "message" || event.topic !== topic ||
        typeof event.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(event.id) ||
        !Number.isSafeInteger(event.time) || Math.abs(now() - event.time * 1000) > 120_000 ||
        seen.has(event.id) || typeof event.message !== "string" || !event.message.trim() ||
        event.message.length > MAX || event.message.includes("\0") ||
        event.attachment || pending >= 12) return;
    const body: string = event.message;
    const sequence = event.sequence_id ?? event.id;
    const placeholder = body === "triggered";
    if (placeholder && (!removePlaceholder || event.title || event.actions?.length || event.tags?.length ||
        typeof sequence !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(sequence))) return;
    if (seen.size >= 2048) { const old = seen.values().next().value; if (old) seen.delete(old); }
    seen.add(event.id);
    pending++;
    queue = queue.then(async () => {
      if (placeholder) await removePlaceholder!(sequence);
      else await deliver(body);
    }).catch(() => {}).finally(() => { pending--; });
    return queue;
  };
}

async function follow(route: Route, auth: string, stop: AbortSignal, single: boolean) {
  const topic = topicFor(route.alias, "out");
  const handle = outboxReader(topic, async text => {
    if (stop.aborted) return;
    try {
      const account = await onlyAccount(rpc);
      if (stop.aborted || account === route.aci) return;
      await sendText(rpc, account, text, route.aci);
    } catch {
      try { await publishNtfy(endpoint(route.alias, "in", single), auth, {
        title: "[System]:", text: "Send not confirmed. Check Signal before retrying.",
        ...(single ? {sequenceId: "relay-"+randomUUID().replaceAll("-","")} : {}),
      }); } catch { /* Never log message data. */ }
    }
  }, Date.now, single, single ? async id => {
    if (stop.aborted) return;
    const r = await fetch(endpoint(route.alias, "out") + "/" + id + "/delete", {
      headers: { Authorization: basicAuth(auth) },
      redirect: "error", signal: AbortSignal.any([stop, AbortSignal.timeout(4000)]),
    });
    await r.body?.cancel();
  } : undefined);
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
  const single = process.env.SIGNAL_NTFY_SINGLE_TOPIC === "1";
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
      void follow(route, auth, controller.signal, single);
    }
  }
  refresh();
  setInterval(refresh, 4000).unref();
  return (sender: string, alert: Alert & {key: string}) => {
    for (const route of routesForSender(routes, sender)) {
      const {title,text,key} = alert;
      void publishNtfy(endpoint(route.alias, "in", single), auth, {
        title: title+":", text,
        ...(single ? {sequenceId: "relay-"+key.slice(0,32)} : {}),
      }).catch(() => {});
    }
  };
}
