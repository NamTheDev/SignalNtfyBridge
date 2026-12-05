
import { readFileSync } from "node:fs";

type Fetch = (url: string, options: Parameters<typeof fetch>[1]) => Promise<Response>;
export type Alert = { title: string; text: string; sequenceId?: string };
export function basicAuth(authFile: string) {
  const credential = readFileSync(authFile, "utf8").trim();
  if (!/^[A-Za-z0-9_.-]{1,64}:[^\p{C}]{8,256}$/u.test(credential)) throw Error("Invalid ntfy credential.");
  return "Basic " + Buffer.from(credential).toString("base64");
}
export async function publishNtfy(
  url: string, authFile: string, alert: Alert, request: Fetch = fetch,
): Promise<void> {
  const endpoint = new URL(url);
  const credential = readFileSync(authFile, "utf8").trim();
  if (
    endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" ||
    !/^\/[a-zA-Z0-9_-]{1,64}$/.test(endpoint.pathname) || endpoint.search || endpoint.hash ||
    endpoint.username || endpoint.password ||
    (alert.sequenceId !== undefined && !/^relay-[a-f0-9]{32}$/.test(alert.sequenceId)) ||
    !alert.title.trim() || /[\r\n]/.test(alert.title) || !alert.text.trim() || alert.text.length > 1024
  ) throw new Error("Invalid private ntfy notification.");
  const r = await request(endpoint.href, {
    method: "POST", headers: {
      Authorization: basicAuth(authFile),
      ...(alert.sequenceId ? { "X-Sequence-ID": alert.sequenceId } : {}),
      Title: "=?UTF-8?B?" + Buffer.from(alert.title).toString("base64") + "?=", Cache: "no", "Content-Type": "text/plain; charset=utf-8",
    },
    body: alert.text, redirect: "error", signal: AbortSignal.timeout(5000),
  });
  await r.body?.cancel();
  if (!r.ok) throw new Error("ntfy notification failed (HTTP " + r.status + ").");
}
