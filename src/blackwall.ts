export function renderBlackwallGate(opts: { colo: string; preview?: boolean }): Response {
  const colo = (opts.colo || "EDGE").replace(/[^A-Z0-9_-]/gi, "").slice(0, 12) || "EDGE";
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ACCESS DENIED</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <link rel="icon" href="/favicon-32x32.png" type="image/png" sizes="32x32" />
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <meta name="theme-color" content="#09090b" />
  <meta name="robots" content="noindex,nofollow" />
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0; height: 100%; background: #09090b; color: #a1a1aa;
      font-family: ui-monospace, "JetBrains Mono", "SF Mono", Menlo, monospace;
      font-size: 13px; line-height: 1.6;
    }
    body {
      display: grid; place-items: center; padding: 24px;
    }
    .gate {
      width: min(560px, 100%);
      border: 1px solid #1f1f23;
      background: #0b0b0e;
      padding: 22px 24px;
      border-radius: 3px;
    }
    .line { margin: 0 0 8px; }
    .deny {
      color: #e11d48;
      font-weight: 600;
      letter-spacing: 0.04em;
    }
    .dim { color: #52525b; font-size: 12px; }
    .caret {
      display: inline-block; width: 7px; height: 13px; vertical-align: -2px;
      background: #e11d48; margin-left: 6px; animation: blink 1.1s steps(1) infinite;
    }
    @keyframes blink { 50% { opacity: 0; } }
    form {
      margin-top: 18px; padding-top: 14px; border-top: 1px solid #18181b;
      display: flex; gap: 8px; align-items: center;
    }
    .prompt { color: #e11d48; user-select: none; }
    input {
      flex: 1; background: transparent; border: 1px solid #27272a; border-radius: 2px;
      color: #f4f4f5; font: inherit; padding: 6px 9px; outline: none;
    }
    input:focus { border-color: #e11d48; }
    button {
      background: #18181b; color: #f4f4f5; border: 1px solid #27272a; border-radius: 2px;
      font: inherit; padding: 6px 12px; cursor: pointer;
    }
    button:hover { border-color: #e11d48; color: #fda4af; }
    .err { color: #fb7185; margin-top: 10px; font-size: 12px; min-height: 18px; }
  </style>
</head>
<body>
  <main class="gate">
    <p class="line deny">[BLACKWALL] ACCESS DENIED. NO ACTIVE DAEMON.<span class="caret" aria-hidden="true"></span></p>
    <p class="line dim">NODE ${colo} // CONTAINMENT PERIMETER ACTIVE${opts.preview ? " // PREVIEW MODE" : ""}</p>
    <form id="unlockForm" autocomplete="off">
      <span class="prompt">&gt;</span>
      <input id="keyInput" type="password" placeholder="operator access key" autofocus required />
      <button type="submit">BREACH</button>
    </form>
    <div class="err" id="errBox">${opts.preview ? "Preview mode: enter any value or remove ?blackwall=1 to return." : ""}</div>
  </main>
  <script>
    const form = document.getElementById("unlockForm");
    const input = document.getElementById("keyInput");
    const errBox = document.getElementById("errBox");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      errBox.textContent = "verifying signature…";
      try {
        const res = await fetch("/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: input.value.trim() })
        });
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          errBox.textContent = j.error || "[BLACKWALL] SIGNATURE REJECTED";
          input.select();
          return;
        }
        const url = new URL(location.href);
        url.searchParams.delete("blackwall");
        location.replace(url.pathname + url.search);
      } catch (err) {
        errBox.textContent = String(err);
      }
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    status: opts.preview ? 200 : 401,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
