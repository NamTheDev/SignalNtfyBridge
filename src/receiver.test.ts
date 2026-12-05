import { expect, test } from "bun:test";
import { directReply } from "./receiver";

test("Signal replies are sanitized and private modes never become notifications", () => {
  const sender = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
  const self = new Set(["aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa"]);
  const envelope = (data: object) => ({jsonrpc:"2.0", method:"receive", params:{envelope:{
    sourceUuid:sender, sourceName:"Example", dataMessage:{timestamp:1000,message:"Hello +1 555 123 4567",...data},
  }}});
  expect(directReply(envelope({}),self)?.alert.text).toBe("Hello [number hidden]");
  expect(directReply(envelope({groupInfo:{type:"DELIVER"}}),self)).toBeUndefined();
  expect(directReply(envelope({expiresInSeconds:60}),self)).toBeUndefined();
  expect(directReply(envelope({viewOnce:true}),self)).toBeUndefined();
  expect(directReply(envelope({reaction:{emoji:"👍"}}),self)).toBeUndefined();
});
