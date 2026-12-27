// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
export const id = "eval-telemetry";
export const version = 1;
export const N = 40 * 384;
const domain = z.enum(["agents10","general","code","defense","writing"]);
const number = z.number().nonnegative();
const group = z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),z.union([number,z.array(number).max(10)])).default({});
export const runtime = z.strictObject({domain,scheduler:group,kv:group,moe:group,engram:group,dspark:group,hardware:group,
  timeline:z.array(z.array(number).max(3)).max(256).optional()});
export const experts = z.strictObject({domain,shape:z.tuple([z.literal(40),z.literal(384)]),hits:z.array(z.int().nonnegative()).length(N)});
export const capture = z.strictObject({seconds:z.int().min(10).max(30).default(30)});
