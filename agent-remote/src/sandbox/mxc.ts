import * as fs from "node:fs";
import * as path from "node:path";
import { prepareContainerRequest, type ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { embeddedMxc } from "../runtime/embedded-mxc.gen.ts";
import { ensureNativeAssetsExtracted } from "../runtime/native-assets.ts";

/**
 * Run the SDK's own executor with the exact request its FFI would receive.
 * The pinned SDK patch only re-exports its serializer. Never reconstruct the
 * platform policy here or resolve executors from the caller's PATH.
 */
export function prepareMxcLaunch(controlDir: string, request: ContainerRequest) {
  if (!embeddedMxc) throw new Error("No MXC executor for this platform.");
  const { binDir } = ensureNativeAssetsExtracted();
  const command = binDir
    ? path.join(binDir, embeddedMxc.sdkArch, embeddedMxc.execFileName)
    : embeddedMxc.execSource;
  const config = path.join(controlDir, "config.json");
  const wire = prepareContainerRequest({
    ...request,
    filesystem: {
      ...request.filesystem,
      deniedPaths: [...(request.filesystem?.deniedPaths ?? []), config],
    },
  });
  fs.writeFileSync(config, JSON.stringify(wire), {
    flag: "wx", mode: 0o600,
  });
  return { command, args: ["--config", config] };
}
