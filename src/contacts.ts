import { openSync, closeSync, writeSync } from "node:fs";
import { ReadStream, isatty } from "node:tty";

export type Contact = { name: string; aci: string };
export const ACI = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const order = new Intl.Collator("vi", { sensitivity: "variant" });

export function cleanName(value: unknown) {
  if (typeof value !== "string") return "";
  const normalized = value.normalize("NFKC").replace(/\p{Cf}/gu, "").trim();
  if (normalized.includes("@") || normalized.includes("://") || ACI.test(normalized)) return "";
  const label = normalized.replace(/[\p{N}]+/gu, " ")
    .replace(/[^\p{L}\p{M}\p{Zs}'’.-]/gu, " ")
    .replace(/\s+/g, " ").replace(/^[ '.’-]+|[ '.’-]+$/g, "");
  return /\p{L}/u.test(label) ? [...label].slice(0, 48).join("") : "";
}

export function signalUsername(value:unknown) {
  if(typeof value!=="string")return "";
  const username=value.trim().replace(/^u:/i,"");
  const parts=/^([a-zA-Z_][a-zA-Z0-9_]{2,31})\.([0-9]{2,6})$/.exec(username);
  return parts && !/[0-9]{7}/.test(parts[1]!) ? username : "";
}

function person(value: unknown): Contact | null {
  if (!value || typeof value !== "object") return null;
  const x=value as Record<string,unknown>;
  if (x.isBlocked || x.isHidden || x.unregistered || typeof x.uuid !== "string" || !ACI.test(x.uuid)) return null;
  const profile = (x.profile ?? {}) as Record<string,unknown>;
  const safeProfile = [cleanName(profile.givenName), cleanName(profile.familyName)].filter(Boolean).join(" ");
  const base = cleanName(x.name) || cleanName(safeProfile);
  const username=signalUsername(x.username);
  const name=username ? (base ? base+" (@"+username+")" : "@"+username) : base;
  return name ? {name, aci:x.uuid.toLowerCase()} : null;
}

export function contacts(value: unknown, ownAci: string): Contact[] {
  if (!Array.isArray(value)) throw Error("Signal contacts unavailable.");
  const byName = new Map<string, Map<string, Contact>>();
  for (const item of value) {
    const contact=person(item);
    if (!contact || contact.aci===ownAci.toLowerCase()) continue;
    const key=contact.name.toLocaleLowerCase("vi");
    const options=byName.get(key) ?? new Map<string, Contact>();
    const previous = options.get(contact.aci);
    if (!previous || order.compare(contact.name, previous.name)<0) options.set(contact.aci,contact);
    byName.set(key,options);
  }
  const unique = [...byName.values()].filter(x=>x.size===1).flatMap(x=>[...x.values()])
    .sort((a,b)=>order.compare(a.name,b.name));
  const seen=new Set<string>();
  return unique.filter(c=> !seen.has(c.aci) && (seen.add(c.aci), true));
}

export const PAGE_SIZE=9;
export function menuKey(chunk:string,page:number,count:number) {
  if (["q","Q","\x1b","\x03","\x04"].includes(chunk)) return {type:"cancel"} as const;
  if ((chunk==="n"||chunk==="N") && (page+1)*PAGE_SIZE<count) return {type:"page",page:page+1} as const;
  if ((chunk==="p"||chunk==="P") && page>0) return {type:"page",page:page-1} as const;
  if (!/^[1-9]$/.test(chunk)) return {type:"ignore"} as const;
  const i=page*PAGE_SIZE+Number(chunk)-1;
  return i<count ? {type:"select",index:i} as const : {type:"ignore"} as const;
}

export type Terminal={input:ReadStream; write:(text:string)=>void};
export function terminal():Terminal & {close:()=>void} {
  let inFd:number | undefined;
  let outFd:number | undefined;
  try {
    inFd=openSync("/dev/tty","r");
    outFd=openSync("/dev/tty","w");
    if (!isatty(inFd)||!isatty(outFd)) throw Error("Not a terminal");
    const input=new ReadStream(inFd);
    input.setEncoding("utf8");
    const fd=outFd;
    const initialRaw = Boolean(input.isRaw);
    let closed = false;
    return {input,write:text=>{writeSync(fd,text);},close:()=>{
      if (closed) return;
      closed = true;
      input.pause();
      try { if (input.isRaw !== initialRaw) input.setRawMode(initialRaw); } catch { /* terminal disconnected */ }
      input.destroy();
      closeSync(fd);
    }};
  } catch {
    if(inFd!==undefined) closeSync(inFd);
    if(outFd!==undefined) closeSync(outFd);
    throw Error("Use an interactive SSH terminal.");
  }
}

function keys<T>(tty:Terminal, next:(chunk:string)=>T|undefined, cancelled:T, raw=true) {
  return new Promise<T>((resolve)=>{
    const input=tty.input;
    const wasRaw=Boolean(input.isRaw);
    const onSignal=()=>done(cancelled);
    const onEnd=()=>done(cancelled);
    const data=(chunk:string)=>{
      try { const result=next(chunk);if(result!==undefined) done(result); }
      catch { done(cancelled); }
    };
    let settled=false;
    function done(value:T) {
      if(settled)return;
      settled=true;
      input.off("data",data);input.off("end",onEnd);input.off("error",onEnd);
      process.off("SIGINT",onSignal);process.off("SIGTERM",onSignal);process.off("SIGHUP",onSignal);
      try {input.setRawMode(wasRaw);} catch { /* hung up */ }
      input.pause();
      resolve(value);
    }
    input.on("data",data);input.once("end",onEnd);input.once("error",onEnd);
    process.once("SIGINT",onSignal);process.once("SIGTERM",onSignal);process.once("SIGHUP",onSignal);
    try { input.setRawMode(raw);input.resume(); } catch { done(cancelled); }
  });
}

export async function draftText(tty:Terminal,limit:number) {
  tty.write("Message: ");
  let buffer="";
  return keys<string | null>(tty,chunk=>{
    const end=chunk.search(/[\r\n]/);
    const part=end<0?chunk:chunk.slice(0,end);
    if(buffer.length<=limit)buffer+=part.replace(/\p{Cc}/gu,"");
    return end<0?undefined:buffer;
  },null,false);
}

export async function chooseContact(tty:Terminal,list:readonly Contact[]) {
  if(!list.length) throw Error("No unique named Signal contacts. Give the contact a distinct name in Signal first.");
  let page=0;
  const draw=()=>{
    list.slice(page*PAGE_SIZE,(page+1)*PAGE_SIZE).forEach((c,i)=>tty.write(String(i+1)+") "+c.name+"\n"));
    if(list.length>PAGE_SIZE) tty.write("P previous · N next\n");
  };
  draw();
  return keys<Contact | null>(tty,chunk=>{
    const k=menuKey(chunk,page,list.length);
    if(k.type==="cancel") return null;
    if(k.type==="select") return list[k.index] ?? null;
    if(k.type==="page"){page=k.page;draw();}
    return undefined;
  },null);
}
