import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRoutes, matchInbound, outboxReader, sendWithReceipt, topicFor } from "./bridge";

test("only recent text from the exact outbox is relayed once and in order", async () => {
  const at = 1800000000000, topic = topicFor("friend","out"), sent: string[] = [];
  const receive = outboxReader(topic, async text => { sent.push(text); }, () => at);
  const msg = { event: "message", topic, id: "first", time: at/1000, message: "Welcome 🙂\nSecond line" };
  for (const bad of [{ event: "keepalive" }, { topic: "another-out" }, { time: at/1000-150 },
    { attachment: {} }, { message: "triggered" }, { message: " " }, { message: "x".repeat(2050) }]) {
    expect(receive(JSON.stringify({ ...msg, ...bad }))).toBeUndefined();
  }
  const first = receive(JSON.stringify(msg));
  expect(receive(JSON.stringify(msg))).toBeUndefined();
  const second = receive(JSON.stringify({ ...msg, id:"second", message:"Another message" }));
  await Promise.all([first, second]);
  expect(sent).toEqual(["Welcome 🙂\nSecond line", "Another message"]);
});

test("only the mapped direct Signal sender gets a route; the mapping is private", () => {
  const root = mkdtempSync(join(tmpdir(),"signalbot-routes-test-"));
  const aci = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const other = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
  try {
    writeFileSync(join(root,"friend.aci"), aci + "\n", { mode:0o600 });
    writeFileSync(join(root,"other.aci"), other + "\n", { mode:0o600 });
    chmodSync(join(root,"other.aci"),0o644);
    const routes = loadRoutes(root);
    expect(routes).toEqual([{ alias:"friend", aci }]);
    expect(matchInbound(routes,aci,{message:"Hey"})).toEqual(routes);
    expect(matchInbound(routes,other,{})).toEqual([]);
    expect(matchInbound(routes,aci,{groupInfo:{type:"DELIVER"}})).toEqual([]);
    expect(matchInbound(routes,aci,{viewOnce:true})).toEqual([]);
    expect(matchInbound(routes,aci,{expiresInSeconds:30})).toEqual([]);
  } finally { rmSync(root,{recursive:true}); }
});

test("only a confirmed send gets a sent receipt; notification failures never resend", async () => {
  let sends = 0;
  const results: string[] = [];
  const receive = async ({title,text}: {title: string; text: string}) => { results.push(title + ": " + text); };
  await sendWithReceipt(async () => false, receive);
  await sendWithReceipt(async () => { sends++; return true; }, receive);
  await sendWithReceipt(async () => { throw Error("synthetic failure"); }, receive);
  await sendWithReceipt(async () => { sends++; return true; }, async () => { throw Error("synthetic ntfy failure"); });
  expect(sends).toBe(2);
  expect(results).toEqual(["[System]: sent", "[System]: Send not confirmed. Check Signal before retrying."]);
});
