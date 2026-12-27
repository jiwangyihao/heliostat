// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
export {plan,hardware,createLaunchRuntime} from "./launch.js";
import type {Engine} from "../engines.js";
import * as telemetry from "./telemetry.js";
import * as tuning from "./tuning.js";
export const id = "deploy-basalt";
export const alias={name:"DeepSeek V4.1 Flash",description:"文本对话、工具调用与可调思考强度。",
 parameters:["tools","tool_choice","stream","stream_options","temperature","top_p","max_tokens","max_completion_tokens","stop","seed","response_format"],
 id:"deepseek-v4.1-flash",aliases:["deepseek-flash","deepseek-v4.1-flash-1214"],matches:(name:string)=>/^deepseek-v4[.]1-flash(?:-|$)/i.test(name)};
export const engine={id:"basalt-deepseek-v41",label:"Basalt · DeepSeek V4.1",
  extensions:["experts","tuning"],routes:["/api/autotune/","/api/telemetry/experts"]};
export const version = 1;
export const assets=["expert-profile.json","startup-plan.json","autotune-config.json","basalt.tar.gz"];
export const mount:NonNullable<Engine["mount"]>=(api,store,serial)=>{
  const ok=(result:unknown)=>({ok:true,result});
  const serialize=(data:unknown)=>Buffer.from(JSON.stringify(data));
    api.get("/telemetry/experts",async()=>await store.latest("experts") ?? {shape:[40,384],hits:Array(40*384).fill(0)});
    api.post("/telemetry/experts",async req=>{
      const profile=telemetry.experts.parse(req.body);
      await store.append("experts",profile);
      return ok(await store.importObject("expert-profile.json",serialize(profile)));
    });

    const id="autotune-experts";
    const status=async()=>tuning.stateOf(await store.getState(id));
    api.get("/autotune/status",async()=>ok(await status()));
    api.post<{Params:{op:string}}>("/autotune/:op",async(req,reply)=>serial(async()=>{
      const {op}=req.params;
      const s=await status();
      if(op==="status") return ok(s);
      const profile=op==="plan"?await store.latest("experts"):null;
      let result;
      try { result=tuning.act(s,op,req.body,profile) }
      catch(err){
        if(err instanceof z.ZodError) throw err;
        return reply.code(400).send({ok:false,error:(err as Error).message});
      }
      await store.setState(id,s);
      if(op==="commit" || op==="rollback"){
        await store.importObject("startup-plan.json",serialize(s.current??{engine:"basalt",layout:8,max_running:10,warm_ids:[]}));
      }
      return ok(result);
    }));

};
