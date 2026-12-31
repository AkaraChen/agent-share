use serde::Deserialize;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io;
use std::net::{Shutdown, TcpListener, TcpStream};
use std::process::{self, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(windows)]
use uds_windows::UnixStream;

const MAX_CONCURRENT_BRIDGES: usize = 128;
static ACTIVE_BRIDGES: AtomicUsize = AtomicUsize::new(0);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SandboxRelaySpec {
    proxy_socket_path: String,
    mcp_socket_path: Option<String>,
    #[serde(default)]
    mcp_port: u16,
    #[serde(default = "default_mcp_path")]
    mcp_path: String,
    mcp_token: Option<String>,
    #[serde(default)]
    env_template: HashMap<String, String>,
    placeholder: String,
}

fn default_mcp_path() -> String {
    "/mcp".to_string()
}

struct BridgeSlot;

impl BridgeSlot {
    fn try_acquire() -> Option<Self> {
        let mut current = ACTIVE_BRIDGES.load(Ordering::Relaxed);
        loop {
            if current >= MAX_CONCURRENT_BRIDGES {
                return None;
            }
            match ACTIVE_BRIDGES.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => return Some(Self),
                Err(actual) => current = actual,
            }
        }
    }
}

impl Drop for BridgeSlot {
    fn drop(&mut self) {
        ACTIVE_BRIDGES.fetch_sub(1, Ordering::AcqRel);
    }
}

fn parse_args() -> Result<(String, Vec<String>), String> {
    let mut args = env::args().skip(1);
    let mut spec_path: Option<String> = None;
    let mut target_args: Vec<String> = Vec::new();

    while let Some(arg) = args.next() {
        if arg == "--" {
            target_args.extend(args);
            break;
        }
        if arg == "--spec" {
            spec_path = args.next();
            continue;
        }
        if let Some(rest) = arg.strip_prefix("--spec=") {
            spec_path = Some(rest.to_string());
        }
    }

    let spec = spec_path.ok_or_else(|| "Missing --spec <path>".to_string())?;
    if target_args.is_empty() {
        return Err("Missing target command after --".to_string());
    }
    Ok((spec, target_args))
}

fn bridge_connection(mut local: TcpStream, socket_path: String, _slot: BridgeSlot) {
    let Ok(mut remote) = UnixStream::connect(&socket_path) else {
        let _ = local.shutdown(Shutdown::Both);
        return;
    };
    let _ = local.set_nodelay(true);
    let Ok(mut local_read) = local.try_clone() else {
        let _ = local.shutdown(Shutdown::Both);
        let _ = remote.shutdown(Shutdown::Both);
        return;
    };
    let Ok(mut remote_write) = remote.try_clone() else {
        let _ = local.shutdown(Shutdown::Both);
        let _ = remote.shutdown(Shutdown::Both);
        return;
    };

    let up_handle = match thread::Builder::new()
        .name("relay-up".to_string())
        .spawn(move || {
            let _ = io::copy(&mut local_read, &mut remote_write);
            let _ = remote_write.shutdown(Shutdown::Write);
        }) {
        Ok(handle) => handle,
        Err(_) => {
            let _ = local.shutdown(Shutdown::Both);
            let _ = remote.shutdown(Shutdown::Both);
            return;
        }
    };

    let _ = io::copy(&mut remote, &mut local);
    let _ = local.shutdown(Shutdown::Write);
    let _ = up_handle.join();
}

fn start_tcp_to_unix_relay(socket_path: String, listen_port: u16) -> io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", listen_port))?;
    let bound_port = listener.local_addr()?.port();
    thread::Builder::new()
        .name("relay-accept".to_string())
        .spawn(move || {
            for incoming in listener.incoming() {
                let Ok(stream) = incoming else {
                    break;
                };
                let Some(slot) = BridgeSlot::try_acquire() else {
                    let _ = stream.shutdown(Shutdown::Both);
                    continue;
                };
                let target_socket = socket_path.clone();
                if thread::Builder::new()
                    .name("relay-conn".to_string())
                    .spawn(move || bridge_connection(stream, target_socket, slot))
                    .is_err()
                {
                    // Drop stream & BridgeSlot cleanly without panicking.
                }
            }
        })?;
    Ok(bound_port)
}

#[cfg(unix)]
mod platform_exec {
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::Command;
    use std::sync::atomic::{AtomicI32, Ordering};

    const SIGINT: i32 = 2;
    const SIGTERM: i32 = 15;

    static CHILD_PGID: AtomicI32 = AtomicI32::new(0);

    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
        fn signal(sig: i32, handler: extern "C" fn(i32)) -> usize;
    }

    extern "C" fn forward_signal(sig: i32) {
        let pgid = CHILD_PGID.load(Ordering::SeqCst);
        if pgid > 0 {
            // Forward signal to the entire child process group.
            unsafe {
                kill(-pgid, sig);
            }
        }
    }

    pub fn spawn_and_wait(cmd: &mut Command) -> Result<i32, String> {
        cmd.process_group(0);
        unsafe {
            signal(SIGINT, forward_signal);
            signal(SIGTERM, forward_signal);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn target command: {e}"))?;
        CHILD_PGID.store(child.id() as i32, Ordering::SeqCst);

        let status = child
            .wait()
            .map_err(|e| format!("Failed waiting for target command: {e}"))?;
        CHILD_PGID.store(0, Ordering::SeqCst);

        if let Some(code) = status.code() {
            Ok(code)
        } else if let Some(sig) = status.signal() {
            Ok(128 + sig)
        } else {
            Ok(1)
        }
    }
}

#[cfg(not(unix))]
mod platform_exec {
    use std::process::Command;

    pub fn spawn_and_wait(cmd: &mut Command) -> Result<i32, String> {
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn target command: {e}"))?;
        let status = child
            .wait()
            .map_err(|e| format!("Failed waiting for target command: {e}"))?;
        Ok(status.code().unwrap_or(1))
    }
}

fn run(spec: SandboxRelaySpec, target_args: Vec<String>) -> Result<i32, String> {
    let proxy_port = start_tcp_to_unix_relay(spec.proxy_socket_path, 0)
        .map_err(|e| format!("Failed to start proxy relay: {e}"))?;
    let proxy_base_url = format!("http://127.0.0.1:{proxy_port}");

    let mut cmd = Command::new(&target_args[0]);
    cmd.args(&target_args[1..])
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    for (k, v) in &spec.env_template {
        cmd.env(k, v.replace(&spec.placeholder, &proxy_base_url));
    }

    if let Some(mcp_sock) = spec.mcp_socket_path {
        let mcp_port = start_tcp_to_unix_relay(mcp_sock, spec.mcp_port)
            .map_err(|e| format!("Failed to start MCP relay: {e}"))?;
        cmd.env(
            "AGENT_REMOTE_MCP_URL",
            format!("http://127.0.0.1:{mcp_port}{}", spec.mcp_path),
        );
        if let Some(token) = spec.mcp_token {
            cmd.env("AGENT_REMOTE_MCP_TOKEN", token);
        }
    }

    platform_exec::spawn_and_wait(&mut cmd)
}

fn main() {
    let (spec_path, target_args) = match parse_args() {
        Ok(v) => v,
        Err(msg) => {
            eprintln!("[sandbox-relay] {msg}");
            process::exit(2);
        }
    };

    let raw = match fs::read_to_string(&spec_path) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("[sandbox-relay] Failed to read spec file {spec_path}: {err}");
            process::exit(2);
        }
    };

    let spec: SandboxRelaySpec = match serde_json::from_str(&raw) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("[sandbox-relay] Invalid spec JSON: {err}");
            process::exit(2);
        }
    };

    match run(spec, target_args) {
        Ok(code) => process::exit(code),
        Err(msg) => {
            eprintln!("[sandbox-relay] {msg}");
            process::exit(1);
        }
    }
}
