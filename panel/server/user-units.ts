// SPDX-License-Identifier: MPL-2.0
import {createHash} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdir,writeFile,readFile} from "node:fs/promises";
import {join} from "node:path";
import {z} from "zod";
import {target,local,type Target,type Supervisor} from "./tunnel.js";

const path=z.string().regex(/^[/][a-zA-Z0-9_./-]+$/);
const port=z.number().int().min(1).max(65535);
const nodes=z.record(z.string(),z.strictObject({
  initial:z.boolean().optional(),unit:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*[.]service$/).optional(),
  session:z.string(),port,remotePort:port,sshPort:port,identity:path,proxy:path,
  publicKey:z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/]{68}$/)
}));
const hash=(s:string|Buffer)=>createHash("sha256").update(s);
export function fingerprint(key:string){return "SHA256:"+hash(Buffer.from(key.split(" ")[1],"base64")).digest("base64").replace(/=+$/,"")}
const generated=(t:Target)=>"heliostat-forward-"+hash(JSON.stringify([t.node,t.session,t.port,t.fingerprint])).digest("hex").slice(0,32)+".service";
const run=promisify(execFile);
const execute=async(cmd:string,args:string[])=>(await run(cmd,args,{timeout:12000})).stdout.trim();
export function userUnits(config:unknown,dir:string,exec=execute,request:typeof fetch=fetch,read=async(file:string)=>readFile(file,"utf8")):Supervisor {
  const pool=nodes.parse(config);
  const verify=(t:Target)=>{
    const n=pool[t.node];
    return Object.hasOwn(pool,t.node)&&n.session===t.session&&n.port===t.port&&fingerprint(n.publicKey)===t.fingerprint;
  };
  const entries=Object.entries(pool);
  const units=entries.map(([,n])=>n.unit).filter(Boolean);
  const boot=entries.filter(([,n])=>n.initial);
  if(boot.length>1 || new Set(units).size!==units.length)throw Error("ambiguous tunnel configuration");
  const initial=boot.map(([node,n])=>target.parse({node,port:n.port,session:n.session,fingerprint:fingerprint(n.publicKey)}))[0];
  const unit=(t:Target)=>verify(t)&&pool[t.node].unit || generated(t);
  async function running(t:Target){
    const state=await exec("systemctl",["--user","show","--value","--property=ActiveState",unit(t)]);
    return ["active","activating","reloading","deactivating"].includes(state);
  }
  return {initial,verify,running,
    async start(t){
      if(!verify(t))throw Error("untrusted host");
      const n=pool[t.node],name=unit(t);
      await mkdir(dir,{recursive:true});
      const file=join(dir,name+".hosts");
      path.parse(file);
      await writeFile(file,`${name} ${n.publicKey}\n`);
      await exec("systemd-run",["--user","--collect","--unit="+name,"--property=Restart=on-failure",
        "--property=RestartSec=5s","--","ssh","-F","none","-N","-T","-p",String(n.sshPort),"-i",n.identity,
        "-o","BatchMode=yes","-o","IdentitiesOnly=yes","-o","StrictHostKeyChecking=yes",
        "-o","HostKeyAlgorithms=ssh-ed25519","-o","HostKeyAlias="+name,"-o","UserKnownHostsFile="+file,
        "-o","GlobalKnownHostsFile=none","-o","ExitOnForwardFailure=yes","-o","ForwardAgent=no",
        "-o","ServerAliveInterval=15","-o","ServerAliveCountMax=3",
        "-o",`ProxyCommand=${n.proxy} ssh --proxy-mode -s ${t.session} -i ${n.identity}`,
        "-L",`127.0.0.1:${t.port}:127.0.0.1:${n.remotePort}`,"root@"+t.session]);
    },
    async stop(t){if(await running(t))await exec("systemctl",["--user","stop",unit(t)])},
    async healthy(t){
      if(!verify(t))return false;
      const n=pool[t.node];
      const pid=await exec("systemctl",["--user","show","--value","--property=MainPID",unit(t)]);
      if(!/^[1-9][0-9]*$/.test(pid))return false;
      const args=(await read(`/proc/${pid}/cmdline`)).split("\0");
      const hosts=args.find(x=>x.startsWith("UserKnownHostsFile="))?.slice(19);
      const proxy=args.find(x=>x.startsWith("ProxyCommand="));
      if(!hosts || !args.includes("StrictHostKeyChecking=yes") || !proxy?.includes(` -s ${t.session} `) ||
         !args.includes(`127.0.0.1:${t.port}:127.0.0.1:${n.remotePort}`))return false;
      const keys=(await read(hosts)).split("\n").filter(x=>x.trim()&&!x.startsWith("#"));
      if(keys.length!==1 || !keys[0].endsWith(" "+n.publicKey))return false;
      const res=await request(local(t.port)+"/health",{redirect:"error",signal:AbortSignal.timeout(2500)});
      if(!res.ok){await res.body?.cancel();return false}
      const h=await res.json();return h?.loaded===true && h.ready!==false;
    }
  };
}
