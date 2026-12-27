// Source mode. scripts/compile.ts temporarily replaces this with target-only file imports.
import * as path from "node:path";
import { mxcTarget } from "./mxc-target.ts";

const target = mxcTarget();
const bin = path.resolve(import.meta.dir, "../../node_modules/@microsoft/mxc-sdk/bin");
export const embeddedMxc = target && {
  ...target,
  ffiSource: path.join(bin, target.sdkArch, target.ffiFileName),
  execSource: path.join(bin, target.sdkArch, target.execFileName),
};
