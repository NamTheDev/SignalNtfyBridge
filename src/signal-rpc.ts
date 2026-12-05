import { join } from "node:path";
import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import { ACI } from "./contacts";
type Params=Record<string,unknown>;
export type Rpc=(method:string,params?:Params)=>Promise<unknown>;
export const socketPath=()=>process.env.SIGNAL_NTFY_SOCKET ?? join(process.env.XDG_RUNTIME_DIR || "/run/user/"+process.getuid!(),"signalbot","rpc.sock");

export async function rpc(method:string,params:Params={},path=socketPath()):Promise<unknown> {
  return new Promise((resolve,reject)=>{
    const id=randomUUID();
    const socket=connect({path});
    let buf="", done=false;
    const sending=method==="send";
    function end(ok:boolean,result?:unknown) {
      if (done) return;
      done=true;clearTimeout(timeout);socket.destroy();
      if(ok) resolve(result);
      else reject(Error(sending?"Send not confirmed. Check Signal before retrying.":"Signal service unavailable. Check the user service."));
    }
    const timeout=setTimeout(()=>end(false),sending?60_000:15_000);
    socket.setEncoding("utf8");
    socket.once("connect",()=>socket.write(JSON.stringify({jsonrpc:"2.0",method,params,id})+"\n"));
    socket.on("data",chunk=>{
      buf+=chunk;
      if (buf.length>8*1024*1024) return end(false);
      let index:number;
      while((index=buf.indexOf("\n"))!==-1) {
        const line=buf.slice(0,index);buf=buf.slice(index+1);
        try {
          const p=JSON.parse(line);
          if(p?.id!==id)continue;
          if(p.error||!("result" in p)) return end(false);
          return end(true,p.result);
        } catch { end(false); return; }
      }
    });
    socket.once("error",()=>end(false));
    socket.once("close",()=>end(false));
  });
}
export async function onlyAccount(call:Rpc) {
  const list=await call("listAccounts");
  if(!Array.isArray(list)||list.length!==1) throw Error("Link one Signal account before sending.");
  const aci:unknown=list[0]?.aci;
  if(typeof aci!=="string"||!ACI.test(aci)) throw Error("No linked Signal account with a local identifier.");
  return aci.toLowerCase();
}
export async function sendText(call:Rpc,account:string,body:string,recipient?:string) {
  if(!ACI.test(account)||(recipient!==undefined&&!ACI.test(recipient))) throw Error("Invalid Signal choice.");
  const result=await call("send",{account,message:body,...(recipient?{recipient:[recipient]}:{noteToSelf:true})});
  const value=result as {results?:unknown[]};
  if(!Array.isArray(value?.results)||!value.results.some(x=>(x as {type?:unknown})?.type==="SUCCESS"))
    throw Error("Send not confirmed. Check Signal before retrying.");
}
