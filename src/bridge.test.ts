import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRoutes, routesForSender, outboxReader, topicFor } from "./bridge";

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
    expect(routesForSender(routes,aci)).toEqual(routes);
    expect(routesForSender(routes,other)).toEqual([]);
  } finally { rmSync(root,{recursive:true}); }
});

test("shared topics delete only bare empty-trigger placeholders and never send them", async () => {
  const removed: string[] = [], messages: string[] = [], topic = "friend", now = 1800000000000;
  const read = outboxReader(topic, async text => { messages.push(text); }, () => now, true,
    async id => { removed.push(id); });
  const event = {event:"message",topic,id:"blank",time:now/1000,message:"triggered"};
  await read(JSON.stringify(event));
  await read(JSON.stringify({...event,id:"titled",title:"Fixture:"}));
  await read(JSON.stringify({...event,id:"withtag",tags:["fixture"]}));
  await read(JSON.stringify({...event,id:"taggedrelay",sequence_id:"relay-test"}));
  await read(JSON.stringify({...event,id:"text",message:"Actual text"}));
  await read(JSON.stringify({...event,event:"message_delete"}));
  expect(removed).toEqual(["blank"]);
  expect(messages).toEqual(["Actual text"]);
});
