// SPDX-License-Identifier: MPL-2.0
export const outputLimit=262144,bodyLimit=16*1024*1024;
export class Slots {
 private counts=new Map<number,number>();private total=0;
 acquire(id:number){
  const n=this.counts.get(id)??0;if(n>=4||this.total>=16)return null;
  this.total++;this.counts.set(id,n+1);let released=false;
  return ()=>{if(released)return;released=true;this.total--;const left=this.counts.get(id)!-1;
   if(left)this.counts.set(id,left);else this.counts.delete(id);};
 }
}
// Output budget does not bound queue time or uncached prefill.
export const generationTimeout=(_budget?:unknown)=>4*60*60*1000;
