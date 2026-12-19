/**
 * The console, chat and status pages are DOCUMENTS on separate ORIGINS, not
 * route trees in one bundle served from one address.
 *
 * That split is only real if several separate places agree, and every one of
 * them fails silently:
 * - `index.html` loads the console entry, `chat.html` the chat entry, and
 *   `status.html` the standalone status entry, or one mounts another's app;
 * - the Vite build lists all documents, or one input silently collapses the
 *   build back into a shared entry and the pages ship the same code;
 * - compose publishes the containers on separate host ports, or the status
 *   page goes down with the console it exists to stay reachable without;
 * - neither container serves another shell's document;
 * - `GET /health` probes each page on its own origin and by its own title, so
 *   both the address and the marker are contracts;
 * - `/origins.js` carries the address of the other shell, generated from the
 *   environment at container start.
 *
 * A typecheck cannot see any of that: the strings all live in files `tsc` never
 * reads. So this is a source check, in the same spirit as the credentials test.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(path, "utf8");

describe("three page documents", () => {
  test("each document loads its own entry module, and only its own", () => {
    const console_ = read("apps/web/index.html");
    const chat = read("apps/web/chat.html");
    const status = read("apps/web/status.html");
    expect(console_).toContain('src="/src/console.tsx"');
    expect(chat).toContain('src="/src/chat.tsx"');
    expect(status).toContain('src="/src/status.tsx"');
    // The failure this guards: one document mounting the other app, which makes
    // the split invisible until someone measures the bundle.
    expect(console_).not.toContain("chat.tsx");
    expect(chat).not.toContain("console.tsx");
    expect(status).not.toContain("console.tsx");
    expect(status).not.toContain("chat.tsx");
  });

  test("the build takes all three documents as inputs", () => {
    const vite = read("apps/web/vite.config.ts");
    expect(vite).toContain('index: path.resolve(webRoot, "index.html")');
    expect(vite).toContain('chat: path.resolve(webRoot, "chat.html")');
    expect(vite).toContain('status: path.resolve(webRoot, "status.html")');
  });

  test("both documents read the other shell's origin before the bundle runs", () => {
    for (const path of ["apps/web/index.html", "apps/web/chat.html"]) {
      const html = read(path);
      // A module script is deferred, so it must come AFTER this one: the first
      // cross-shell link is rendered before anything asynchronous could resolve.
      const origins = html.indexOf('src="/origins.js"');
      const entry = html.indexOf("<script type=\"module\"");
      expect(origins).toBeGreaterThan(-1);
      expect(entry).toBeGreaterThan(origins);
    }
  });

  // The container that answers :3100 must not hand out the console document.
  // This is the isolation, stated as something a test can fail: with one origin
  // and `/chat` forwarded from the console edge, `/console` was reachable from
  // the chat URL and both documents shared a session.
  test("no container serves another shell's document", () => {
    const consoleConf = read("apps/web/nginx/console.conf");
    const chatConf = read("apps/web/nginx/chat.conf");
    const statusConf = read("apps/web/nginx/status.conf");
    // The console no longer forwards chat anywhere: chat is its own origin.
    expect(consoleConf).not.toContain("chat_upstream");
    expect(consoleConf).not.toMatch(/location (=\s*)?\/chat/);
    // The chat origin answers with chat.html and never with index.html.
    expect(chatConf).toContain("try_files $uri $uri/ /chat.html;");
    // A path, not the word: this file's own comment names the document it must
    // not serve, and that sentence should never be what fails the test.
    expect(chatConf).not.toContain("/index.html");
    expect(chatConf).not.toContain("index index.html;");
    // The status origin serves only its standalone document, not another shell's.
    expect(statusConf).toContain("try_files $uri $uri/ /status.html;");
    expect(statusConf).not.toContain("/index.html");
    expect(statusConf).not.toContain("/chat.html");
  });

  test("each origin serves its document at / and neither redirects there", () => {
    const consoleConf = read("apps/web/nginx/console.conf");
    const chatConf = read("apps/web/nginx/chat.conf");
    const statusConf = read("apps/web/nginx/status.conf");
    // The prefixes are gone: console and chat are separate hostnames, so each shell
    // owns the root of its own origin. A `return 301 /chat` here would be a redirect
    // into a path the router no longer has, i.e. one bounce per load.
    for (const conf of [consoleConf, chatConf, statusConf]) {
      expect(conf).not.toMatch(/return 301 \/chat/);
      expect(conf).not.toMatch(/location = \/ \{/);
    }
    expect(chatConf).toContain("try_files $uri $uri/ /chat.html;");
    expect(statusConf).toContain("try_files $uri $uri/ /status.html;");
  });

  test("the console owns / and keeps /console only as a redirect", () => {
    const app = read("apps/web/src/console-app.tsx");
    // The console mounts at the root of its origin.
    expect(app).toContain('path="/"');
    expect(app).toContain('path="/console/*"');
    // A page mounted at BOTH addresses would be two live URLs for one page.
    expect(app).not.toContain('path="/console"\n');
  });

  // Each origin calls the API on its own behalf - same-origin, so no CORS grant
  // and no third address in the page. Both must include the same proxy file.
  test("all origins carry the proxied surfaces, from one included file", () => {
    for (const path of ["apps/web/nginx/console.conf", "apps/web/nginx/chat.conf", "apps/web/nginx/status.conf"]) {
      expect(read(path)).toContain("include /etc/nginx/waypoint/proxies.conf;");
    }
    const proxies = read("apps/web/nginx/proxies.conf");
    // `/cap/` carries a `^~` modifier (a plain prefix would lose to the static
    // asset regex), so each one is named in full rather than built from a path.
    const directives = [
      "location ^~ /cap/ {",
      "location /api/oauth/ {",
      // `^~`, not a plain prefix: both confs carry a static-asset REGEX location, and a regex
      // outranks a plain prefix - `/api/logos/openai.svg` was answered by nginx's own 404 without
      // ever reaching the proxy. Any proxied path ending in a static extension is affected.
      "location ^~ /api/ {",
      "location /v1/ {",
      "location /v1beta/ {",
      "location /mcp/ {",
    ];
    for (const directive of directives) {
      expect(proxies).toContain(directive);
    }
    // The MCP dashboard page answers with the CONSOLE document, so it stays out
    // of the shared include: the chat origin must never serve index.html.
    expect(read("apps/web/nginx/console.conf")).toMatch(/location = \/mcp \{/);
    expect(proxies).not.toMatch(/location = \/mcp \{/);
  });

  test("compose publishes the three documents on three origins", () => {
    const compose = read("docker-compose.yml");
    expect(compose).toContain('"3000:443"');
    expect(compose).toContain('"3100:443"');
    expect(compose).toContain('"3200:443"');
    expect(compose).toContain('"3000:443/udp"');
    expect(compose).toContain('"3100:443/udp"');
    expect(compose).toContain('"3200:443/udp"');
    // The address of the other shell is generated per container, not baked into
    // the bundle: it is a deployment fact.
    expect(compose).toContain("CONSOLE_ORIGIN: ${CONSOLE_ORIGIN:-https://localhost:3000}");
    expect(compose).toContain("CHAT_ORIGIN: ${CHAT_ORIGIN:-https://localhost:3100}");
    expect(compose).not.toContain("WAYPOINT_TLS_CERT");
    expect(compose).not.toContain("WAYPOINT_TLS_KEY");
    expect(compose).not.toContain("fullchain.pem:ro");
    expect(compose.match(/\/run\/waypoint-tls:rw,nosuid,nodev,noexec,size=1048576,mode=0700/g)?.length).toBe(3);
    expect(compose).not.toContain("/etc/nginx/waypoint/tls");
  });

  test("only the public model listing has a stale-on-error proxy cache", () => {
    const common = read("apps/web/nginx/common.conf");
    const proxies = read("apps/web/nginx/proxies.conf");
    expect(common).toContain("proxy_cache_path /var/cache/nginx/waypoint-public");
    expect(proxies).toMatch(/location = \/v1\/models \{/);
    const block = proxies.slice(proxies.indexOf("location = /v1/models {"));
    expect(block.slice(0, block.indexOf("location /v1/"))).toContain(
      "proxy_cache_use_stale error timeout invalid_header updating",
    );
    expect(proxies).toContain("proxy_cache_background_update on;");
    expect(block).toContain('proxy_cache_key "$scheme$request_method$host$http_origin$request_uri";');
    expect(proxies).toContain("add_header X-Waypoint-Cache $upstream_cache_status always;");
  });

  test("all origins terminate TLS 1.3 with hybrid PQ key exchange only", () => {
    for (const name of ["console.conf", "chat.conf", "status.conf"]) {
      const conf = read(`apps/web/nginx/${name}`);
      expect(conf).toContain("listen 443 ssl;");
      expect(conf).toContain("listen 443 quic reuseport;");
      expect(conf).toContain("http2 on;");
      expect(conf).toContain("http3 on;");
      expect(conf).toContain("ssl_protocols TLSv1.3;");
      expect(conf).toContain("ssl_session_cache shared:WaypointTLS:10m;");
      expect(conf).toContain("ssl_session_tickets on;");
      expect(conf).toContain("add_header Alt-Svc 'h3=\"$waypoint_h3_authority\"; ma=86400' always;");
      expect(read("apps/web/nginx/common.conf")).toContain("map $http_host $waypoint_h3_authority");
      expect(conf).toContain("ssl_conf_command Groups X25519MLKEM768;");
      expect(conf).toContain(
        "ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256;"
      );
      expect(conf).toContain(
        'add_header Strict-Transport-Security "max-age=63072000" always;'
      );
      expect(conf).toContain("ssl_certificate /run/waypoint-tls/fullchain.pem;");
      expect(conf).toContain("ssl_certificate_key /run/waypoint-tls/privkey.pem;");
      expect(conf).not.toContain("X25519:P-256");
    }
    const dockerfile = read("apps/web/Dockerfile");
    expect(dockerfile).toContain("RUN apk add --no-cache openssl");
    expect(dockerfile).toContain("openssl req -x509");
    expect(dockerfile).toContain("rm -rf /run/waypoint-tls");
  });

  test("TLS keypair is generated inside the container, never mounted from the host", () => {
    const script = read("apps/web/nginx/docker-entrypoint.d/50-waypoint-tls.sh");
    expect(script).toContain('tls_dir="${WAYPOINT_TLS_DIR:-/run/waypoint-tls}"');
    expect(script).toContain("umask 077");
    expect(script).toContain('chmod 600 "$tls_dir/privkey.pem"');
    expect(script).toContain("CONSOLE_ORIGIN");
    expect(script).toContain("CHAT_ORIGIN");
    expect(script).toContain("-addext \"subjectAltName=$san\"");
    expect(script).toContain("openssl req -x509");
    expect(script).not.toContain("/etc/nginx/waypoint/tls");
  });

  test("one image, three main configs, all validated at build", () => {
    const dockerfile = read("apps/web/Dockerfile");
    expect(dockerfile).toContain("COPY apps/web/nginx/ /etc/nginx/waypoint/");
    expect(dockerfile).toContain("nginx -t -c /etc/nginx/waypoint/console.conf");
    expect(dockerfile).toContain("nginx -t -c /etc/nginx/waypoint/chat.conf");
    expect(dockerfile).toContain("nginx -t -c /etc/nginx/waypoint/status.conf");
    // The console is what a bare `docker run` of this image starts.
    expect(dockerfile).toContain(
      'CMD ["nginx", "-c", "/etc/nginx/waypoint/console.conf", "-g", "daemon off;"]'
    );
    const compose = read("docker-compose.yml");
    expect(compose).toContain(
      'command: ["nginx", "-c", "/etc/nginx/waypoint/chat.conf", "-g", "daemon off;"]'
    );
    expect(compose).toContain(
      'command: ["nginx", "-c", "/etc/nginx/waypoint/status.conf", "-g", "daemon off;"]'
    );
  });

  test("origins.js is generated at container start, not baked at build", () => {
    const dockerfile = read("apps/web/Dockerfile");
    expect(dockerfile).toContain(
      "COPY apps/web/nginx/docker-entrypoint.d/ /docker-entrypoint.d/"
    );
    // Executable, or the nginx entrypoint skips it and both values stay empty -
    // every cross-shell link then resolves same-origin and 404s.
    expect(dockerfile).toContain("chmod +x /docker-entrypoint.d/*.sh");
    const hook = read("apps/web/nginx/docker-entrypoint.d/40-document-origins.sh");
    expect(hook).toContain("CONSOLE_ORIGIN");
    expect(hook).toContain("CHAT_ORIGIN");
    expect(hook).toContain("/usr/share/nginx/html/origins.js");
    // Trailing slashes would produce `//chat` and a 301 to a different origin
    // spelling than the operator configured.
    expect(hook).toContain('console_origin="${console_origin%/}"');
  });

  test("neither bundle imports the other page's screens", () => {
    const chat = read("apps/web/src/chat-app.tsx");
    const console_ = read("apps/web/src/console-app.tsx");
    const status = read("apps/web/src/status.tsx");
    expect(chat).not.toContain("pages/Dashboard");
    expect(console_).not.toContain("pages/QuickChat");
    expect(console_).not.toContain("pages/ChatSettings");
  });

  // The two documents are two origins, so the session is per origin by design.
  // A shared token is the single-origin behaviour the split removes, and it
  // sneaks back in the moment a login redirects to `/` instead of to its own
  // document's home.
  test("a signed-in shell lands on its own home", () => {
    const form = read("apps/web/src/components/login-form.tsx");
    expect(form).toContain("navigate(homePath())");
    expect(form).not.toMatch(/navigate\("\/"\)/);
    const origins = read("apps/web/src/lib/origins.ts");
    // Both shells now answer at "/" of their OWN origin, so "home" is the same path
    // and a different document. `homePath()` goes through `documentUrl` for exactly
    // that reason: a raw "/" here would be right in production and wrong in dev,
    // where chat still lives at /chat on the shared Vite port.
    expect(origins).toContain('return documentUrl(currentDocument, "/");');
  });

  // A rebuild is invisible while the browser holds the previous document: the
  // document names a hashed bundle, the bundle is `immutable` for a year, and a
  // document with no Cache-Control is reused heuristically (10% of its age by
  // Last-Modified). That is how a page deleted from source kept coming back on
  // every navigation between the shells. The documents must be `no-store`; the
  // hashed assets must stay cacheable.
  test("all documents are no-store and the hashed assets stay immutable", () => {
    for (const path of [
      "apps/web/nginx/console.conf",
      "apps/web/nginx/chat.conf",
      "apps/web/nginx/status.conf",
    ]) {
      const conf = read(path);
      const documentBlock = conf.slice(conf.indexOf("    location / {"));
      expect(documentBlock).toContain('add_header Cache-Control "no-store" always;');
      expect(conf).toContain('add_header Cache-Control "public, immutable";');
    }
    // /mcp is its own exact-match block and answers the console document too.
    expect(read("apps/web/nginx/console.conf")).toMatch(
      /location = \/mcp \{[^}]*add_header Cache-Control "no-store" always;/
    );
  });

  test("the health probe asks each document on its own origin, by its own title", () => {
    const api = read("apps/api/src/routes/health.ts");
    const console_ = read("apps/web/index.html");
    const chat = read("apps/web/chat.html");
    // One origin for both pages is the pre-split shape: the chat probe would then
    // read whatever the console edge answered and report it as chat.
    expect(api).toContain('process.env.WEB_ORIGIN ?? "http://console:80"');
    expect(api).toContain('process.env.CHAT_WEB_ORIGIN ?? "http://chat:80"');
    expect(api).toContain("origin: CHAT_WEB_ORIGIN");
    // The probe reads the document's own <title>; a rename here and a probe
    // reporting "down" for a working page are the same edit.
    expect(api).toContain('marker: "<title>Waypoint</title>"');
    expect(api).toContain('marker: "<title>Waypoint Chat</title>"');
    expect(console_).toContain("<title>Waypoint</title>");
    expect(chat).toContain("<title>Waypoint Chat</title>");
  });
});
