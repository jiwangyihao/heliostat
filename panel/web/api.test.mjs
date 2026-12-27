// SPDX-License-Identifier: MPL-2.0
import test from "node:test"
import assert from "node:assert/strict"
import {connect,operations} from "./api.ts"

test("all endpoints use memory-only bearer and same-origin requests", async t=>{
  const value=crypto.randomUUID()
  const calls=[]
  t.mock.method(globalThis,"fetch",async(path,options)=>{
    assert.equal(options.headers.get("Authorization"),`Bearer ${value}`)
    assert.equal(options.mode,"same-origin")
    assert.equal(options.redirect,"error")
    assert.equal(options.credentials,"omit")
    assert.equal(options.cache,"no-store")
    calls.push([path,options.method,options.body&&JSON.parse(options.body)])
    return Response.json(options.body?{ok:true,result:42}:{hits:[]})
  })
  const api=connect(value)
  await api.status();assert.deepEqual(await api.experts(),{hits:[]})
  await api.capture(30);await api.capture(0);await api.reload("demo");await api.deploy()
  for(const name of operations) assert.equal(await api.tune(name,{x:1}),42)
  assert.deepEqual(calls,[
    ["/api/status","GET",undefined],["/api/telemetry/experts","GET",undefined],
    ["/api/telemetry/deep_capture","POST",{seconds:30}],
    ["/api/telemetry/deep_capture","POST",{seconds:0}],
    ["/api/plugins/demo/reload","POST",{}],["/api/deploy","POST",{}],
    ...["plan","approve","commit","rollback","status"].map(name=>[`/api/autotune/${name}`,"POST",{x:1}])
  ])
  api.close(); assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted,true)
})

test("invalid tokens and failed gates never report success",async t=>{
  assert.throws(()=>connect("  "))
  const value=crypto.randomUUID(), api=connect(value)
  t.mock.method(globalThis,"fetch",async()=>Response.json({ok:false,error:`gate ${value}`}))
  await assert.rejects(api.tune("commit"),/gate •••$/)
  fetch.mock.mockImplementation(async()=>new Response(null,{status:401}))
  await assert.rejects(api.status(),/令牌无效/)
  api.close()
})
