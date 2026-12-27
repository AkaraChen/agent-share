// The SDK ships no native MXC pair for Intel Macs.
export function mxcTarget(platform = process.platform, arch = process.arch) {
  if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
    return { sdkArch: arch, ffiFileName: "libmxc_ffi.so", execFileName: "lxc-exec" };
  }
  if (platform === "darwin" && arch === "arm64") {
    return { sdkArch: arch, ffiFileName: "libmxc_ffi.dylib", execFileName: "mxc-exec-mac" };
  }
  if (platform === "win32" && arch === "x64") {
    return { sdkArch: arch, ffiFileName: "mxc_ffi.dll", execFileName: "wxc-exec.exe" };
  }
  return null;
}
