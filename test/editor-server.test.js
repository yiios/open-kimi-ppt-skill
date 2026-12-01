import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { contentTypes, createEditorServer } from "../lib/editor-server.js";
import { findBrowserExecutable } from "../lib/pptx/cdp.mjs";
import { EOT_MAGIC_NUMBER, EOT_VERSION_2_2, isEotBuffer, parseEotHeader } from "../lib/pptx/eot.mjs";
import { screenshotDeck } from "../lib/pptx/screenshot.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const minimalFixture = join(projectRoot, "skills", "open-kimi-ppt", "tests", "fixtures", "minimal");

async function withServer(callback, options = {}) {
  const server = createEditorServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

test("serves the PPTD editor and its JavaScript modules", async () => {
  await withServer(async (url) => {
    const index = await fetch(`${url}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type"), /^text\/html/);
    const html = await index.text();
    assert.match(html, /打开 PPTD 文件夹/);
    assert.match(html, /local-bridge\.js/);

    const bridge = await fetch(`${url}/local-bridge.js`);
    assert.equal(bridge.status, 200);
    assert.match(bridge.headers.get("content-type"), /^text\/javascript/);

    const wasm = await fetch(`${url}/neo-ppt/assets/pptd_wasm_bg-DPPWdROu.wasm`);
    assert.equal(wasm.status, 200);
  });
});

test("returns 404 for files outside the packaged editor", async () => {
  await withServer(async (url) => {
    const response = await fetch(`${url}/missing.js`);
    assert.equal(response.status, 404);
  });
});

test("supports HEAD requests without a response body", async () => {
  await withServer(async (url) => {
    const response = await fetch(`${url}/local-shell.css`, { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
  });
});

test("serves complete font, image, and module MIME types", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-mime-"));
  const cases = [
    ["a.ttf", "font/ttf"],
    ["a.otf", "font/otf"],
    ["a.woff", "font/woff"],
    ["a.woff2", "font/woff2"],
    ["a.fntdata", "application/vnd.ms-fontobject"],
    ["a.ico", "image/x-icon"],
    ["a.png", "image/png"],
    ["a.jpg", "image/jpeg"],
    ["a.jpeg", "image/jpeg"],
    ["a.gif", "image/gif"],
    ["a.webp", "image/webp"],
    ["a.mjs", "text/javascript; charset=utf-8"],
    ["a.wasm", "application/wasm"],
  ];

  try {
    for (const [filename] of cases) {
      writeFileSync(join(root, filename), Buffer.from("ok"));
    }
    await withServer(
      async (url) => {
        for (const [filename, expected] of cases) {
          assert.equal(contentTypes.get(`.${filename.split(".").pop()}`), expected);
          const res = await fetch(`${url}/${filename}`);
          assert.equal(res.status, 200, filename);
          assert.equal(res.headers.get("content-type"), expected, filename);
        }
      },
      { editorDirectory: root },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("editor/index.html allows font/icon CDNs while blocking Kimi cloud and Google APIs", async () => {
  const html = readFileSync(join(projectRoot, "editor", "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 1, "expected inline bootstrap script in editor/index.html");

  const fetched = [];
  const xhrSent = [];
  const fakeWindow = {
    INJECT_ENV: {},
    fetch(input) {
      const url = typeof input === "string" ? input : input?.url;
      fetched.push(url);
      return Promise.resolve({ status: 200, passthrough: true, url });
    },
  };
  function FakeXHR() {}
  FakeXHR.prototype.open = function open(method, url) {
    this._url = url;
  };
  FakeXHR.prototype.send = function send() {
    xhrSent.push(this._url);
  };
  const sandbox = {
    window: fakeWindow,
    localStorage: { setItem() {} },
    document: { documentElement: { classList: { remove() {}, add() {} } } },
    Response: class FakeResponse {
      constructor(body, init) {
        this.body = body;
        this.status = init?.status ?? 200;
        this.intercepted = true;
      }
    },
    XMLHttpRequest: FakeXHR,
  };
  vm.runInNewContext(scripts[0][1], sandbox);

  const allowedUrls = [
    "https://statics.kimi.ai/neo-design-static/p-font/MiSans.ttf",
    "https://statics.kimi.ai/neo-design-static/p-font/LXGW%20Bright.ttf",
    "https://statics.kimi.ai/neo-design-static/g-font/Inter.ttf",
    "https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap",
    "https://fonts.gstatic.com/s/inter/v18/font.woff2",
    "https://statics.moonshot.cn/kimi-ppt/font-awesome/svgs/solid/star.svg",
    "http://127.0.0.1:55173/payload.json",
  ];
  for (const url of allowedUrls) {
    const res = await fakeWindow.fetch(url);
    assert.equal(res.passthrough, true, `expected fetch to allow ${url}`);
    const xhr = new FakeXHR();
    xhr.open("GET", url);
    xhr.send();
    assert.ok(xhrSent.includes(url), `expected XHR to allow ${url}`);
  }

  const blockedUrls = [
    "https://www.kimi.com/apiv2/kimi.ppt/sign",
    "/apiv2/kimi.ppt/export",
    "https://www.kimi.com/slides/123",
    "https://api.kimi.ai/v1/chat",
    "https://statics.kimi.ai/other/endpoint",
    "https://slides.kimi.moonshot.cn/api",
    "https://gator.volces.com/log",
    "https://accounts.google.com/o/oauth2/auth",
    "https://www.googleapis.com/drive/v3/files",
    "https://docs.google.com/presentation/d/abc",
  ];
  for (const url of blockedUrls) {
    const res = await fakeWindow.fetch(url);
    assert.equal(res.intercepted, true, `expected fetch to block ${url}`);
    const beforeLen = xhrSent.length;
    const xhr = new FakeXHR();
    xhr.open("GET", url);
    xhr.send();
    assert.equal(xhrSent.length, beforeLen, `expected XHR to block ${url}`);
  }
});

test("/__local-eot-font converts local TTF, passes through EOT, guards traversal, returns 404 for missing, and supports POST", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-eot-endpoint-"));
  const deckDir = join(root, "deck");
  const outsideDir = join(root, "outside");
  try {
    mkdirSync(join(deckDir, "fonts"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const sampleTtf = join(projectRoot, "editor", "neo-ppt", "assets", "KaTeX_Main-Regular-ypZvNtVU.ttf");
    const sampleEot = join(projectRoot, "editor", "neo-ppt", "fonts", "fnt", "HedvigLettersSans.fntdata");
    const ttfBytes = readFileSync(sampleTtf);
    const eotBytes = readFileSync(sampleEot);

    copyFileSync(sampleTtf, join(deckDir, "fonts", "local.ttf"));
    copyFileSync(sampleEot, join(deckDir, "fonts", "prepacked.fntdata"));
    copyFileSync(sampleTtf, join(outsideDir, "secret.ttf"));
    symlinkSync(join(outsideDir, "secret.ttf"), join(deckDir, "fonts", "escape-link.ttf"));

    await withServer(
      async (url) => {
        // 1. Local TTF -> EOT v2.2 (magic 0x504C, flags=0) + HEAD
        const ttfRes = await fetch(
          `${url}/__local-eot-font?src=${encodeURIComponent("fonts/local.ttf")}&family=${encodeURIComponent("KaTeX_Main")}`,
        );
        assert.equal(ttfRes.status, 200);
        assert.equal(ttfRes.headers.get("content-type"), "application/vnd.ms-fontobject");
        const converted = Buffer.from(await ttfRes.arrayBuffer());
        assert.equal(isEotBuffer(converted), true);
        const hdr = parseEotHeader(converted);
        assert.equal(hdr.version, EOT_VERSION_2_2);
        assert.equal(hdr.magicNumber, EOT_MAGIC_NUMBER);
        assert.equal(hdr.flags, 0);
        assert.equal(hdr.familyName, "KaTeX_Main");
        assert.equal(Buffer.from(converted.subarray(hdr.headerLength)).equals(ttfBytes), true);

        const headRes = await fetch(
          `${url}/__local-eot-font?src=${encodeURIComponent("fonts/local.ttf")}&family=${encodeURIComponent("KaTeX_Main")}`,
          { method: "HEAD" },
        );
        assert.equal(headRes.status, 200);
        assert.equal(Number(headRes.headers.get("content-length")), converted.length);
        assert.equal(await headRes.text(), "");

        // 2. Existing EOT (.fntdata) passthrough byte-identically
        const eotRes = await fetch(
          `${url}/__local-eot-font?src=${encodeURIComponent("fonts/prepacked.fntdata")}`,
        );
        assert.equal(eotRes.status, 200);
        assert.equal(eotRes.headers.get("content-type"), "application/vnd.ms-fontobject");
        const passthrough = Buffer.from(await eotRes.arrayBuffer());
        assert.equal(passthrough.equals(eotBytes), true);

        // 3. Path traversal & symlink escape -> 403
        for (const badSrc of [
          "../outside/secret.ttf",
          "fonts/../../outside/secret.ttf",
          "/etc/passwd",
          "file:///etc/passwd",
          "fonts/escape-link.ttf",
        ]) {
          const badRes = await fetch(`${url}/__local-eot-font?src=${encodeURIComponent(badSrc)}`);
          assert.equal(badRes.status, 403, `expected 403 for ${badSrc}, got ${badRes.status}`);
        }

        // 4. Missing local file -> 404; missing src param -> 400
        const missingRes = await fetch(`${url}/__local-eot-font?src=${encodeURIComponent("fonts/does-not-exist.ttf")}`);
        assert.equal(missingRes.status, 404);
        const noSrcRes = await fetch(`${url}/__local-eot-font`);
        assert.equal(noSrcRes.status, 400);

        // 5. POST /__local-eot-font raw TTF -> EOT v2.2; empty POST -> 400
        const postRes = await fetch(`${url}/__local-eot-font?family=${encodeURIComponent("PostedFont")}`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: ttfBytes,
        });
        assert.equal(postRes.status, 200);
        assert.equal(postRes.headers.get("content-type"), "application/vnd.ms-fontobject");
        const postEot = Buffer.from(await postRes.arrayBuffer());
        assert.equal(isEotBuffer(postEot), true);
        const postHdr = parseEotHeader(postEot);
        assert.equal(postHdr.version, EOT_VERSION_2_2);
        assert.equal(postHdr.magicNumber, EOT_MAGIC_NUMBER);
        assert.equal(postHdr.flags, 0);
        assert.equal(postHdr.familyName, "PostedFont");

        const emptyPostRes = await fetch(`${url}/__local-eot-font`, { method: "POST", body: Buffer.alloc(0) });
        assert.equal(emptyPostRes.status, 400);
      },
      { deckDirectory: deckDir },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("/__local-eot-font handles Google Fonts CSS2 TrueType UA, weight-400 preference, /l/font EOT passthrough, and WOFF2-only rejection", async () => {
  const sampleTtf = readFileSync(
    join(projectRoot, "editor", "neo-ppt", "assets", "KaTeX_Main-Regular-ypZvNtVU.ttf"),
  );
  const sampleEot = readFileSync(
    join(projectRoot, "editor", "neo-ppt", "fonts", "fnt", "HedvigLettersSans.fntdata"),
  );

  const requestedPaths = [];
  const cssUserAgents = [];

  const mockOrigin = createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    requestedPaths.push(parsed.pathname);
    const base = `http://127.0.0.1:${mockOrigin.address().port}`;

    if (parsed.pathname === "/css-ttf") {
      cssUserAgents.push(req.headers["user-agent"] || "");
      const css = [
        `@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-weight: 700; src: url(${base}/font-700.ttf) format('truetype'); }`,
        `@font-face { font-family: 'JetBrains Mono'; font-style: italic; font-weight: 400; src: url(${base}/font-400-italic.ttf) format('truetype'); }`,
        `@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-weight: 400; src: url(${base}/font-400.ttf) format('truetype'); }`,
      ].join("\n");
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end(css);
      return;
    }

    if (parsed.pathname === "/css-eot-kit") {
      const css = `@font-face { font-family: 'KitFont'; font-style: normal; font-weight: 400; src: url(${base}/l/font?kit=abc123&v=v24); }`;
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end(css);
      return;
    }

    if (parsed.pathname === "/css-woff2-only") {
      const css = `@font-face { font-family: 'WoffOnly'; font-style: normal; font-weight: 400; src: url(${base}/only.woff2) format('woff2'); }`;
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end(css);
      return;
    }

    if (parsed.pathname === "/font-400.ttf") {
      res.writeHead(200, { "Content-Type": "font/ttf" });
      res.end(sampleTtf);
      return;
    }

    if (parsed.pathname === "/l/font") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(sampleEot);
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  mockOrigin.listen(0, "127.0.0.1");
  await once(mockOrigin, "listening");
  const mockBase = `http://127.0.0.1:${mockOrigin.address().port}`;

  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input?.url;
    if (rawUrl && rawUrl.startsWith("https://fonts.googleapis.com/css2?")) {
      const u = new URL(rawUrl);
      const fam = (u.searchParams.get("family") || "").split(":")[0];
      const route =
        fam === "JetBrains Mono"
          ? "/css-ttf"
          : fam === "KitFont"
            ? "/css-eot-kit"
            : "/css-woff2-only";
      return realFetch(`${mockBase}${route}`, init);
    }
    return realFetch(input, init);
  };

  try {
    await withServer(async (url) => {
      // 1. TrueType UA + format('truetype') weight-400 normal preference
      const gfUrl = "https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;700&display=swap";
      const resTtf = await realFetch(
        `${url}/__local-eot-font?src=${encodeURIComponent(gfUrl)}&family=${encodeURIComponent("JetBrains Mono")}`,
      );
      assert.equal(resTtf.status, 200);
      assert.equal(resTtf.headers.get("content-type"), "application/vnd.ms-fontobject");
      assert.ok(cssUserAgents.length >= 1);
      assert.doesNotMatch(cssUserAgents[0], /MSIE 6/i);
      assert.match(cssUserAgents[0], /Android|AppleWebKit|Safari/i);
      assert.ok(requestedPaths.includes("/font-400.ttf"), JSON.stringify(requestedPaths));
      assert.equal(requestedPaths.includes("/font-700.ttf"), false);
      assert.equal(requestedPaths.includes("/font-400-italic.ttf"), false);

      const eotBuf = Buffer.from(await resTtf.arrayBuffer());
      assert.equal(isEotBuffer(eotBuf), true);
      const hdr = parseEotHeader(eotBuf);
      assert.equal(hdr.version, EOT_VERSION_2_2);
      assert.equal(hdr.magicNumber, EOT_MAGIC_NUMBER);
      assert.equal(hdr.flags, 0);
      assert.equal(hdr.familyName, "JetBrains Mono");

      // 2. Extensionless /l/font?kit=... EOT passthrough
      const kitUrl = "https://fonts.googleapis.com/css2?family=KitFont";
      const resKit = await realFetch(`${url}/__local-eot-font?src=${encodeURIComponent(kitUrl)}`);
      assert.equal(resKit.status, 200);
      const kitBuf = Buffer.from(await resKit.arrayBuffer());
      assert.equal(kitBuf.equals(sampleEot), true);

      // 3. WOFF2-only CSS rejected with HTTP 502
      const woffUrl = "https://fonts.googleapis.com/css2?family=WoffOnly";
      const resWoff = await realFetch(`${url}/__local-eot-font?src=${encodeURIComponent(woffUrl)}`);
      assert.equal(resWoff.status, 502);
    });
  } finally {
    globalThis.fetch = realFetch;
    mockOrigin.close();
    await once(mockOrigin, "close");
  }
});

test(
  "pure Node screenshotDeck renders minimal fixture, selective -p, overview, --no-overview, jpg/png, and --compare",
  { skip: !findBrowserExecutable(), timeout: 120000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "open-kimi-screenshot-"));
    try {
      // 1. Minimal fixture: default PNG + overview.jpg
      const minOut = join(root, "min-out");
      const minRes = await screenshotDeck(minimalFixture, { output: minOut, scale: 1, force: true });
      assert.equal(minRes.exporter, "node-local-editor");
      assert.equal(minRes.pages, 1);
      assert.equal(minRes.format, "png");
      assert.equal(minRes.overview, join(minOut, "overview.jpg"));
      const pngBytes = readFileSync(join(minOut, "pages", "page-1.png"));
      assert.deepEqual([...pngBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]); // PNG magic
      const ovBytes = readFileSync(minRes.overview);
      assert.deepEqual([...ovBytes.subarray(0, 2)], [0xff, 0xd8]); // JPEG magic

      // 2. Minimal fixture: --no-overview + --format jpg
      const jpgOut = join(root, "jpg-out");
      const jpgRes = await screenshotDeck(minimalFixture, {
        output: jpgOut,
        format: "jpg",
        scale: 1,
        overview: false,
        force: true,
      });
      assert.equal(jpgRes.format, "jpg");
      assert.equal(jpgRes.overview, null);
      assert.equal(existsSync(join(jpgOut, "overview.jpg")), false);
      const jpgBytes = readFileSync(join(jpgOut, "pages", "page-1.jpg"));
      assert.deepEqual([...jpgBytes.subarray(0, 2)], [0xff, 0xd8]);

      // 3. Multi-page .kanva.pptd deck: selective -p 1,3 + --compare pixel diff
      const deckDir = join(root, "multi-deck");
      mkdirSync(join(deckDir, "pages"), { recursive: true });
      const manifest = join(deckDir, "poster.kanva.pptd");
      writeFileSync(
        manifest,
        "version: v2\ntitle: Multi Test\nsize: [640, 360]\npages:\n  - pages/page-1.page\n  - pages/page-2.page\n  - pages/page-3.page\n",
      );
      const makePage = (bg, label) =>
        `pageType: content\nbackground:\n  type: solid\n  color: '${bg}'\nelements:\n  - elementId: title\n    elementType: text\n    bounds: [40, 120, 560, 100]\n    content:\n      text: '<p>${label}</p>'\n      fontSize: 36\n      color: '#FFFFFF'\n`;
      writeFileSync(join(deckDir, "pages", "page-1.page"), makePage("#112233", "Slide One"));
      writeFileSync(join(deckDir, "pages", "page-2.page"), makePage("#223344", "Slide Two"));
      writeFileSync(join(deckDir, "pages", "page-3.page"), makePage("#334455", "Slide Three"));

      const refOut = join(root, "ref-out");
      const refRes = await screenshotDeck(manifest, {
        output: refOut,
        pages: "1,3",
        scale: 1,
        overview: false,
        force: true,
      });
      assert.equal(refRes.pages, 2);
      assert.equal(refRes.totalPages, 3);
      assert.equal(existsSync(join(refOut, "pages", "page-1.png")), true);
      assert.equal(existsSync(join(refOut, "pages", "page-2.png")), false);
      assert.equal(existsSync(join(refOut, "pages", "page-3.png")), true);

      // Mutate page 1 heavily, leave page 3 identical -> verify --compare detects page 1 drift & page 3 match
      writeFileSync(join(deckDir, "pages", "page-1.page"), makePage("#FF2200", "Changed Completely"));
      const cmpOut = join(root, "cmp-out");
      const diffOut = join(root, "diff-out");
      const cmpRes = await screenshotDeck(manifest, {
        output: cmpOut,
        pages: "1,3",
        scale: 1,
        overview: false,
        compare: refOut,
        threshold: 0.02,
        diffOut,
        force: true,
      });
      assert.equal(cmpRes.diffs.length, 2);
      const d1 = cmpRes.diffs.find((d) => d.index === 1);
      const d3 = cmpRes.diffs.find((d) => d.index === 3);
      assert.equal(d1.exceeded, true, JSON.stringify(d1));
      assert.ok(d1.mismatchRatio > 0.5, JSON.stringify(d1));
      assert.equal(existsSync(join(diffOut, "page-1.png")), true);
      assert.equal(d3.exceeded, false, JSON.stringify(d3));
      assert.ok(d3.mismatchRatio <= 0.02, JSON.stringify(d3));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
