// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {mkdir, mkdtemp, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {loadColabPlugin} from "./colab-plugin.js";

test("only a single explicitly trusted local compute.colab implementation can load", async t => {
  const root = await mkdtemp(join(tmpdir(), "plugins-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const dir = join(root, "trusted");
  await mkdir(dir);
  const config = (text:string) => writeFile(join(dir,"plugins.config.json"),text);
  const slot = {id:"colab-auth",trusted:true,entry:"local.mjs"};
  const json = (patch:object) => JSON.stringify({"compute.colab":{...slot,...patch}});
  const invalid = () => assert.rejects(loadColabPlugin(dir), /Invalid compute.colab/);
  await invalid();
  await config("{}");
  assert.equal(await loadColabPlugin(dir), await loadColabPlugin());
  await writeFile(join(root,"outside.mjs"),`export default {id:"colab-auth",capability:"compute.colab",apiVersion:1,create(){}}`);
  await symlink(join(root,"outside.mjs"),join(dir,"escape.mjs"));
  await writeFile(join(dir,"local.mjs"),`export default {id:"colab-auth",capability:"compute.colab",apiVersion:2,create(){}}`);
  for (const text of ["{", "[]", json({}), json({trusted:false}), json({id:"other"}),
    json({entry:"escape.mjs"}),json({entry:"../outside.mjs"}),json({entry:"https://example.invalid/plugin.js"}),
    json({entry:join(root,"outside.mjs")}),json({entry:"missing.mjs"}),json({extra:1}),
    `{"compute.colab":{},"compute.colab":${JSON.stringify(slot)}}`]) {
    await config(text);
    await invalid();
  }
});
