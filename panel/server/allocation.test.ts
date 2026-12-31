import test from "node:test";
import assert from "node:assert/strict";
import {allocationPanel} from "./app.js";
test("isolated allocator rejects inference, unauthorized starts and parallel starts",async t=>{
 let active=false;const status=()=>({active});
 const app=allocationPanel({async start(){if(active)throw Error();active=true;return status()},async stop(){active=false;return status()},status},"test");
 t.after(()=>app.close());
 const url="/api/colab/allocation",headers={authorization:"Bearer test"};
 for(const path of ["models","chat/completions","responses"])assert.equal((await app.inject({url:"/v1/"+path,method:"POST",headers})).statusCode,503);
 assert.equal((await app.inject({url:url+"/start",method:"POST"})).statusCode,401);
 const post=(action:string)=>app.inject({url:url+action,method:"POST",headers});
 assert.equal((await post("/start")).statusCode,200);assert.equal((await post("/start")).statusCode,409);
 assert.ok((await app.inject({url,headers})).json().active);assert.equal((await post("/stop")).json().active,false);
});
