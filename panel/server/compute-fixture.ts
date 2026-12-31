import {z} from "zod";
import {createComputeRuntime,type ComputeHost,type ComputeConfig} from "./compute.js";
export const hardware={sku:"fixture",probe:"inspect",match:"G4_OK",mismatch:"WRONG_GPU"};
export const command={argv:["fixture"],env:{}};
export function createLaunchRuntime(host?:ComputeHost,cfg?:ComputeConfig){
 return createComputeRuntime(host,cfg,{hardware,parseStart(body){
  const {attempts}=z.strictObject({confirm:z.literal("START_G4"),attempts:z.number().int().min(1).max(3).default(1)}).parse(body);
  return {command,attempts};
 }});
}
