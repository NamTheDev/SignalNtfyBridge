import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFrames } from "./receiver";

for (const [single, prefixAlias] of [[false, ""], [true, "other"], [true, "friend"]] as const)
  test("relay routes the selected contact only; shared topic: "+single+", prefix alias: "+prefixAlias, async () => {
  const root = mkdtempSync(join(tmpdir(), "signal-ntfy-relay-"));
  const me = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const friend = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
  const outsider = "cccccccc-cccc-4ccc-accc-cccccccccccc";
  const socket = join(root, "rpc.sock"), auth = join(root, "auth"), routes = join(root, "routes");
  mkdirSync(routes, {mode:0o700});
  writeFileSync(auth,"relay:fake-test-password",{mode:0o600});
  writeFileSync(join(routes,"friend.aci"),friend,{mode:0o600});
  const posts: {path:string; body:string; cache:string | null; seq:string | null; title:string | null}[] = [];
  const sends: unknown[] = [];
  let inboxSent = false;
  let outboxReady = false;
  let notify: (()=>void) | undefined;
  const sendInbox = () => { if (!inboxSent && outboxReady && notify) { inboxSent=true; notify(); } };
  let emit: ((line: string) => void) | undefined;
  const http = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/friend/json") {
      const event = {event:"message",topic:"friend",id:"fixture",time:Math.floor(Date.now()/1000),message:"outbound fixture"};
      const wire = JSON.stringify(event)+"\n";
      return new Response(new ReadableStream({start(c) { emit = line => c.enqueue(new TextEncoder().encode(line)); emit(wire+wire); outboxReady=true; sendInbox(); }}));
    }
    if (req.method === "POST") {
      const body=await req.text(), seq=req.headers.get("X-Sequence-ID"), title=req.headers.get("Title");
      posts.push({path,body,cache:req.headers.get("Cache"),seq,title});
      if (single) {
        const event = {event:"message",topic:"friend",id:"serverreply",time:Math.floor(Date.now()/1000),message:body};
        emit?.(JSON.stringify({...event,sequence_id:seq})+"\n");
        emit?.(JSON.stringify({...event,id:"untagged",title:"Fixture:"})+"\n");
      }
    }
    return new Response("ok");
  }});
  const rpc = createServer(peer => peer.on("data", parseFrames(65536,line => {
    const request = JSON.parse(line);
    const put = (msg:unknown) => peer.write(JSON.stringify(msg)+"\n");
    const respond = (result:unknown) => put({jsonrpc:"2.0",id:request.id,result});
    if(request.method==="listAccounts") respond([{aci:me}]);
    if(request.method==="send") {
      sends.push(request.params);
      respond({results:[{type:"SUCCESS"}]});
    }
    if(request.method==="subscribeReceive") {
      respond(1);
      const receive = (sourceUuid:string, dataMessage:object) => put({jsonrpc:"2.0",method:"receive",
        params:{result:{envelope:{sourceUuid,sourceName:"Fixture",dataMessage}}}});
      const timestamp = Date.now();
      const message = {timestamp,message:"reply fixture +1 555 123 4567"};
      notify=()=>{
        receive(friend,message);
        receive(friend,message);
        receive(outsider,{...message,timestamp:timestamp+1});
        receive(friend,{...message,timestamp:timestamp+2,expiresInSeconds:60});
      };
      sendInbox();
    }
  })));
  await new Promise<void>((resolve,reject) => {rpc.once("error",reject);rpc.listen(socket,resolve);});
  const proc = Bun.spawn([process.execPath,"src/cli.ts","run"],{env:{...process.env,
    SIGNAL_NTFY_SOCKET:socket,SIGNAL_NTFY_URL:"http://127.0.0.1:"+http.port,
    SIGNAL_NTFY_PREFIX_ALIAS:prefixAlias,SIGNAL_NTFY_AUTH_FILE:auth,SIGNAL_NTFY_ROUTES_DIR:routes,SIGNAL_NTFY_SINGLE_TOPIC:single?"1":"0",SIGNAL_NTFY_READY_FILE:join(root,"ready"),
  },stdout:"ignore",stderr:"ignore"});
  try {
    const until = Date.now()+4000;
    while((sends.length===0||posts.length===0)&&Date.now()<until)await Bun.sleep(20);
    await Bun.sleep(100);
    expect(sends).toEqual([{account:me,recipient:[friend],message:prefixAlias==="friend"?"ntfy》outbound fixture":"outbound fixture"}]);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({path:single?"/friend":"/friend-replies",body:"reply fixture [number hidden]",cache:"no",
      title:"=?UTF-8?B?"+Buffer.from("Fixture:").toString("base64")+"?="});
    if (single) expect(posts[0]?.seq).toMatch(/^relay-[a-f0-9]{32}$/);
    else expect(posts[0]?.seq).toBeNull();
  } finally {
    proc.kill();
    await proc.exited;
    http.stop(true);
    await new Promise<void>(resolve=>rpc.close(()=>resolve()));
    rmSync(root,{recursive:true});
  }
},7000);
