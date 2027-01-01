import crypto from "node:crypto";
import { AwsClient } from "aws4fetch";

// SHA-256 of the entire lowercased personal display name, including "'s Account".
// Keep the name private and the pin independent of the deployment environment.
const ownerPin = "09eb559eb51eaa4dd5f37a7a71ecb2267f010e9bd1e1ba35456c95f00ba41ca1";

async function checkAccount(id, token) {
  let account;
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${id}`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json();
    if (response.ok && data.success === true) account = data.result;
  } catch {
    throw new Error("Could not verify Cloudflare account");
  }
  const org = account?.managed_by;
  if (account?.id !== id || org?.parent_org_id || org?.parent_org_name || org?.root_org_id ||
      typeof account.name !== "string" || crypto.hash("sha256", account.name.toLowerCase()) !== ownerPin) {
    throw new Error("Expected the pinned personal Cloudflare account");
  }
}

export async function r2Store(env) {
  const {
    CLOUDFLARE_ACCOUNT_ID: id, CLOUDFLARE_ACCOUNT_ID_SHA256: pin,
    RUNTIME_CF_ACCOUNT_READ_TOKEN: token,
    RUNTIME_R2_ACCESS_KEY_ID: accessKeyId, RUNTIME_R2_SECRET_ACCESS_KEY: secretAccessKey,
  } = env;
  if (!/^[0-9a-f]{32}$/.test(id) || crypto.hash("sha256", id) !== pin) {
    throw new Error("Wrong Cloudflare account ID");
  }
  if (!token || !accessKeyId || !secretAccessKey) throw new Error("Missing restricted credentials");
  await checkAccount(id, token);
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto", retries: 0 });
  const base = `https://${id}.r2.cloudflarestorage.com/agent-share-cdn/`;

  async function request(method, key, body) {
    // Don't log SDK exceptions, response bodies, account IDs or signed headers.
    let response;
    try {
      response = await client.fetch(base + key, {
        method, body, redirect: "error", signal: AbortSignal.timeout(120_000),
        headers: body ? {
          "If-None-Match": "*",
          "X-Amz-Content-Sha256": crypto.hash("sha256", body),
          "Content-Type": key.endsWith(".zst") ? "application/zstd" : "text/plain",
        } : { "Accept-Encoding": "identity" },
      });
      if (method === "GET" && response.status === 404) return null;
      if (response.status === 200 && !response.headers.has("content-encoding")) {
        return Buffer.from(await response.arrayBuffer());
      }
    } catch {
      throw new Error(`R2 ${method} failed: ${key}`);
    }
    throw new Error(`Unexpected R2 ${method} response for ${key} (HTTP ${response.status})`);
  }
  return {
    get: key => request("GET", key),
    put: (key, bytes) => request("PUT", key, bytes),
  };
}
