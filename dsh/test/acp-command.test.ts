import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mock, test } from "node:test";
import { BinaryManager, getCachedBinaryPath } from "../src/host/binary-manager.ts";

test("the verified ACP command survives upgrades, rollback and a bad cache", async () => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-acp-current-"));
  // Two real --version executables, including on Windows where a script cannot
  // stand in for an .exe. No agent or external download is needed.
  const cli = (name: string, arg: string) =>
    execFileSync(name, [arg], { encoding: "utf8" }).trim();
  const versionOf = (file: string) => cli(file, "--version").replace(/^v/, "");
  const install = (name: string, version = versionOf(name)) => {
    const file = getCachedBinaryPath(dshHome, version);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const executable = execFileSync(name, ["-p", "process.execPath"], { encoding: "utf8" }).trim();
    fs.copyFileSync(executable, file, fs.constants.COPYFILE_FICLONE);
    return { file, version };
  };

  try {
    const first = install("bun");
    const second = install("node");
    const manager = new BinaryManager({ dshHome, env: {} });
    const command = getCachedBinaryPath(dshHome, "current");
    for (const { version, file } of [first, second, first]) {
      manager.configure({ version });
      assert.equal(await manager.activateAcpBinary(), null);
      assert.equal(await manager.restoreExistingBinary(), file);
      assert.equal(await manager.activateAcpBinary(), command);
      assert.equal(await manager.activateAcpBinary(), command);
      assert.equal(versionOf(command), version);
      assert.equal(manager.resolveExistingBinaryPath(), file);
    }

    install("bun", "99.99.99");
    manager.configure({ version: "99.99.99" });
    assert.equal(await manager.restoreExistingBinary(), null);
    assert.equal(await manager.activateAcpBinary(), null);
    assert.equal(fs.realpathSync(command), fs.realpathSync(first.file));

    const current = path.dirname(command);
    const failRename = mock.method(fs.promises, "rename", async (_src: string, dest: string) => {
      assert.equal(dest, current);
      await fs.promises.unlink(dest);
      throw new Error("interrupted replacement");
    });
    try {
      manager.configure({ version: second.version });
      await manager.restoreExistingBinary();
      await assert.rejects(manager.activateAcpBinary(), /interrupted replacement/);
    } finally {
      failRename.mock.restore();
    }
    assert.equal(versionOf(command), first.version);
    assert.deepEqual(fs.readdirSync(path.dirname(current)).filter(name => name.startsWith("current.")), []);

    fs.unlinkSync(current);
    fs.mkdirSync(current);
    manager.configure({ version: second.version });
    await manager.restoreExistingBinary();
    await assert.rejects(manager.activateAcpBinary(), /not a cache link/);
    assert.ok(fs.lstatSync(current).isDirectory());
  } finally {
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});
