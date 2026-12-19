export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function randomToken(prefix: string, byteLen = 24): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return `${prefix}_${base64UrlEncode(buf)}`;
}

export async function sha256Base64Url(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return base64UrlEncode(new Uint8Array(digest));
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyPkceS256(codeVerifier: string, expectedChallenge: string): Promise<boolean> {
  if (!codeVerifier || codeVerifier.length < 43 || codeVerifier.length > 128) return false;
  const computed = await sha256Base64Url(codeVerifier);
  return constantTimeEqual(computed, expectedChallenge);
}

export function isAllowedRedirectUri(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.hash) return false;
    if (u.protocol === "https:") return Boolean(u.hostname);
    if (u.protocol === "http:") {
      return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

export function parseBasicAuth(header: string | null): { clientId: string; clientSecret: string } | null {
  if (!header || !header.startsWith("Basic ")) return null;
  try {
    const decoded = atob(header.slice(6).trim());
    const idx = decoded.indexOf(":");
    if (idx === -1) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return null;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderOAuthErrorPage(title: string, message: string, status = 400): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>EREBUS // OAUTH ERROR</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0; height: 100%; background: #09090b; color: #a1a1aa;
      font-family: ui-monospace, "JetBrains Mono", "SF Mono", Menlo, monospace; font-size: 13px;
    }
    body { display: grid; place-items: center; padding: 24px; }
    .box { width: min(560px, 100%); border: 1px solid #1f1f23; background: #0d0d10; padding: 22px 24px; border-radius: 3px; }
    .err { color: #e11d48; font-weight: 700; margin: 0 0 10px; }
    p { margin: 0; line-height: 1.6; }
  </style>
</head>
<body>
  <main class="box">
    <p class="err">[BLACKWALL] ${escapeHtml(title)}</p>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function renderOAuthAuthorizePage(params: {
  colo: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
  agentId: string;
  alreadyAuthenticated: boolean;
  authRequired: boolean;
  errorMsg?: string;
}): Response {
  let redirectHost = params.redirectUri;
  try {
    const u = new URL(params.redirectUri);
    redirectHost = `${u.origin}${u.pathname}`;
  } catch {}

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>EREBUS // AUTHORIZE MCP LINK</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <meta name="robots" content="noindex,nofollow" />
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0; min-height: 100%; background: #09090b; color: #f4f4f5;
      font-family: ui-monospace, "JetBrains Mono", "SF Mono", Menlo, monospace; font-size: 13px; line-height: 1.55;
    }
    body { display: grid; place-items: center; padding: 24px; }
    .card {
      width: min(560px, 100%); border: 1px solid #1f1f23; background: #0e0e11;
      border-radius: 3px; padding: 22px 24px;
    }
    .kicker { color: #e11d48; font-weight: 700; letter-spacing: 0.06em; margin: 0 0 6px; }
    .sub { color: #71717a; font-size: 11.5px; margin: 0 0 18px; }
    .meta {
      border: 1px solid #1f1f23; background: #09090b; border-radius: 3px;
      padding: 12px 14px; margin-bottom: 16px; display: grid; gap: 8px;
    }
    .row { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; }
    .k { color: #71717a; flex-shrink: 0; }
    .v { color: #f4f4f5; text-align: right; word-break: break-all; }
    .field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
    .field label { color: #a1a1aa; font-size: 11.5px; }
    input[type="password"], input[type="text"] {
      width: 100%; background: #09090b; border: 1px solid #2e2e36; border-radius: 3px;
      color: #f4f4f5; font: inherit; padding: 8px 10px; outline: none;
    }
    input:focus { border-color: #e11d48; }
    .note { color: #22c55e; font-size: 12px; margin: 0 0 14px; }
    .err {
      color: #fda4af; background: rgba(225, 29, 72, 0.12); border: 1px solid rgba(225, 29, 72, 0.4);
      border-radius: 3px; padding: 8px 10px; margin-bottom: 14px; font-size: 12px;
    }
    .actions { display: flex; gap: 10px; justify-content: flex-end; margin-top: 6px; }
    button {
      font: inherit; font-size: 12px; padding: 8px 14px; border-radius: 3px; cursor: pointer;
    }
    .btn-deny { background: #121216; color: #a1a1aa; border: 1px solid #2e2e36; }
    .btn-deny:hover { color: #fff; border-color: #52525b; }
    .btn-approve { background: #e11d48; color: #fff; border: 1px solid #e11d48; font-weight: 700; }
    .btn-approve:hover { filter: brightness(1.08); }
  </style>
</head>
<body>
  <main class="card">
    <p class="kicker">[BLACKWALL] MCP LINK AUTHORIZATION</p>
    <p class="sub">NODE ${escapeHtml(params.colo)} // OAUTH 2.1 PKCE HANDSHAKE</p>

    <div class="meta">
      <div class="row"><span class="k">CLIENT</span><span class="v">${escapeHtml(params.clientName)}</span></div>
      <div class="row"><span class="k">CLIENT ID</span><span class="v">${escapeHtml(params.clientId)}</span></div>
      <div class="row"><span class="k">CALLBACK</span><span class="v">${escapeHtml(redirectHost)}</span></div>
      <div class="row"><span class="k">SCOPE</span><span class="v">${escapeHtml(params.scope || "mcp")}</span></div>
    </div>

    ${params.errorMsg ? `<div class="err">${escapeHtml(params.errorMsg)}</div>` : ""}

    <form method="POST" action="/oauth/authorize" autocomplete="off">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />

      <div class="field">
        <label for="agentIdInput">TARGET DURABLE OBJECT SHARD</label>
        <input id="agentIdInput" name="agent_id" type="text" value="${escapeHtml(params.agentId)}" required />
      </div>

      ${
        params.authRequired
          ? params.alreadyAuthenticated
            ? `<p class="note">● Operator session verified via Blackwall cookie.</p>`
            : `<div class="field">
                <label for="keyInput">OPERATOR ACCESS KEY (EREBUS_TOKEN)</label>
                <input id="keyInput" name="operator_token" type="password" placeholder="Enter EREBUS_TOKEN to approve" autofocus required />
              </div>`
          : `<p class="note">● Local dev mode (EREBUS_TOKEN unset).</p>`
      }

      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-deny" formnovalidate>DENY</button>
        <button type="submit" name="decision" value="approve" class="btn-approve">APPROVE ACCESS</button>
      </div>
    </form>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
