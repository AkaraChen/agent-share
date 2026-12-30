import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";

export interface SandboxRelaySpecFile {
  proxySocketPath: string;
  mcpSocketPath: string | null;
  mcpPort: number;
  mcpPath: string;
  mcpToken: string | null;
  envTemplate: Record<string, string>;
  placeholder: string;
}

function startTcpToUnixRelay(
  socketPath: string,
  listenPort = 0,
): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((client) => {
      const upstream = net.connect(socketPath);
      client.pipe(upstream);
      upstream.pipe(client);
      const closeBoth = () => {
        if (!client.destroyed) client.destroy();
        if (!upstream.destroyed) upstream.destroy();
      };
      client.once("error", closeBoth);
      client.once("close", closeBoth);
      upstream.once("error", closeBoth);
      upstream.once("close", closeBoth);
    });
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("sandbox-relay: failed to resolve loopback relay port"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

/**
 * Hidden internal subcommand handler (`agent-remote __sandbox-relay --spec <path> -- <cmd> [args...]`).
 *
 * Runs INSIDE the MXC sandbox (`networkMode: "none"`) without requiring `BUN_BE_BUN=1`
 * (which is stripped by Bun 1.5+ `--trim` single-file executables):
 * 1. Starts loopback `127.0.0.1` TCP-to-UDS relays for `StaticApiKeyProxy` and optional MCP bridge.
 * 2. Injects placeholder-substituted proxy env vars (never exposing real API keys).
 * 3. Spawns the target command with inherited stdio and forwards SIGINT/SIGTERM.
 */
export async function runHiddenSandboxRelay(argv: readonly string[]): Promise<number> {
  let specPath: string | undefined;
  let targetArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      targetArgs = argv.slice(i + 1);
      break;
    }
    if (token === "--spec" && i + 1 < argv.length) {
      specPath = argv[i + 1];
      i += 1;
    }
  }

  if (!specPath) {
    process.stderr.write("[agent-remote __sandbox-relay] Missing --spec <path>\n");
    return 2;
  }

  if (targetArgs.length === 0) {
    process.stderr.write("[agent-remote __sandbox-relay] Missing target command after --\n");
    return 2;
  }

  const spec = JSON.parse(fs.readFileSync(specPath, "utf8")) as SandboxRelaySpecFile;

  const proxyRelay = await startTcpToUnixRelay(spec.proxySocketPath, 0);
  const proxyBaseUrl = `http://127.0.0.1:${proxyRelay.port}`;
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(spec.envTemplate)) {
    childEnv[k] = v.replaceAll(spec.placeholder, proxyBaseUrl);
  }

  let mcpRelay: { server: net.Server; port: number } | null = null;
  try {
    if (spec.mcpSocketPath) {
      mcpRelay = await startTcpToUnixRelay(spec.mcpSocketPath, spec.mcpPort);
      childEnv.AGENT_REMOTE_MCP_URL = `http://127.0.0.1:${mcpRelay.port}${spec.mcpPath}`;
      if (spec.mcpToken) {
        childEnv.AGENT_REMOTE_MCP_TOKEN = spec.mcpToken;
      }
    }
  } catch (err) {
    proxyRelay.server.close();
    process.stderr.write(
      `[agent-remote __sandbox-relay] Failed to start MCP relay: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }

  return await new Promise<number>((resolve) => {
    const child = spawn(targetArgs[0]!, targetArgs.slice(1), {
      stdio: "inherit",
      env: childEnv,
    });

    const forwardSignal = (sig: NodeJS.Signals) => {
      try {
        child.kill(sig);
      } catch {
        // Ignore if already exited
      }
    };
    const onSigInt = () => forwardSignal("SIGINT");
    const onSigTerm = () => forwardSignal("SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    const cleanup = () => {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      proxyRelay.server.close();
      mcpRelay?.server.close();
    };

    child.once("error", (err) => {
      process.stderr.write(`[agent-remote __sandbox-relay] error: ${err.message}\n`);
      cleanup();
      resolve(1);
    });

    child.once("exit", (code, signal) => {
      cleanup();
      resolve(signal ? 128 : (code ?? 0));
    });
  });
}

if (import.meta.main) {
  void runHiddenSandboxRelay(process.argv.slice(2)).then(
    (exitCode) => process.exit(exitCode),
    (err) => {
      process.stderr.write(
        `[agent-remote __sandbox-relay] ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    },
  );
}
