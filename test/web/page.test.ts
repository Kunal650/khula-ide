import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { expect, onTestFinished, test } from "vitest";
import { isPublicAddress, isSameSite, parseWebUrl } from "../../src/core/web/address.ts";
import { htmlToText } from "../../src/core/web/html.ts";
import { readPage } from "../../src/core/web/page.ts";

const BASE = new URL("https://docs.example.com/guide/start");

test.each([
  "file:///etc/passwd", "ftp://example.com/", "javascript:alert(1)", "data:text/html,x", "example.com", "", "https://",
  "https://user:pass@example.com/", "https://user@example.com/", `https://example.com/${"a".repeat(2_000)}`,
  "http://localhost/", "http://LOCALHOST:3000/", "http://localhost./", "http://a.localhost/", "http://127.0.0.1/", "http://127.1/", "http://0x7f000001/",
  "http://2130706433/", "http://0177.0.0.1/", "http://0/", "http://10.0.0.1/", "http://172.20.1.1/", "http://192.168.1.1/admin", "http://169.254.169.254/latest/meta-data",
  "http://100.100.100.200/", "http://[::1]/", "http://[::]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://[fe80::1]/", "http://[fd00::1]/",
  "http://[64:ff9b::7f00:1]/", "http://[2002:7f00:1::]/", "http://router/", "http://printer.local/", "http://metadata.google.internal/", "http://nas.home.arpa/", "http://\u24db\u24de\u24d2\u24d0\u24db\u24d7\u24de\u24e2\u24e3/",
])("is not an address for the agent: %j", (input) => {
  expect(() => parseWebUrl(input)).toThrow();
});

test("one spelling for an address", () => {
  expect(parseWebUrl("HTTPS://Docs.Example.com:443/a/../b?q=1#part").href).toBe("https://docs.example.com/b?q=1");
  expect(parseWebUrl("https://example.com./x").href).toBe("https://example.com/x");
  expect(parseWebUrl("https://b\u00fccher.example/").host).toBe("xn--bcher-kva.example");
  expect(parseWebUrl("http://93.184.215.14/").host).toBe("93.184.215.14");
  const same = (a: string, b: string): boolean => isSameSite(new URL(a), new URL(b));
  expect(same("http://example.com/", "https://www.example.com/x")).toBe(true);
  expect(same("https://example.com/", "http://example.com/")).toBe(false);
  expect(same("https://example.com/", "https://evil.example.com/")).toBe(false);
  expect(same("https://example.com/", "https://example.com:8443/")).toBe(false);
  expect(["8.8.8.8", "2606:4700::1111"].every(isPublicAddress)).toBe(true);
  expect(["::1", "fe80::1%eth0", "::ffff:8.8.8.8", "nonsense", "255.255.255.255", "224.0.0.1"].some(isPublicAddress)).toBe(false);
});

/** A server on this computer, which the real check would refuse. */
async function serve(listener: RequestListener): Promise<{ url: string; port: number }> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  return { url: `http://localhost:${port}`, port };
}
const open = (signal = new AbortController().signal) => ({ signal, mayFollow: () => true, isPublic: () => true });

test("sends the address and nothing about the person", async () => {
  let seen: unknown;
  const { url } = await serve((req, res) => {
    seen = req.headers;
    res.setHeader("content-type", "text/html; charset=iso-8859-1");
    res.setHeader("set-cookie", "a=b");
    res.end(Buffer.from("<title>Hi &amp; hello</title><h1>Caf\u00e9</h1>", "latin1"));
  });
  const page = await readPage(new URL(`${url}/x?y=1`), open());
  expect(page).toMatchObject({ url: `${url}/x?y=1`, status: 200, title: "Hi & hello", text: "# Caf\u00e9", cut: false });
  expect(Object.keys(seen as object).sort()).toEqual(["accept", "accept-encoding", "connection", "host", "user-agent"]);
  expect(seen).toMatchObject({ "user-agent": "Khula" });
});

test("a name that leads to this computer is refused, whatever it is called", async () => {
  let asked = 0;
  const { port } = await serve((_, res) => { asked++; res.end("inside"); });
  // Past parseWebUrl on purpose: this is the check of what the DNS says.
  await expect(readPage(new URL(`http://localhost:${port}/`), { signal: new AbortController().signal, mayFollow: () => true })).rejects.toThrow(/own network/);
  expect(asked).toBe(0);
});

test("redirects: inside the site they are followed, elsewhere they are told", async () => {
  const targets: Record<string, string> = {
    "/a": "/b", "/loop": "/loop", "/away": "https://other.example/x?y", "/local": "http://169.254.169.254/latest", "/file": "file:///etc/passwd", "/denied": "/no",
  };
  const { url } = await serve((req, res) => {
    const to = targets[req.url!];
    if (to) res.writeHead(302, { location: to }).end();
    else res.end("there");
  });
  // parseWebUrl refuses localhost itself, so an allowed redirect is tried with a name for it.
  await expect(readPage(new URL(`${url}/a`), open())).rejects.toThrow(/own network/);
  expect(await readPage(new URL(`${url}/away`), open())).toMatchObject({ movedTo: "https://other.example/x?y", text: "" });
  await expect(readPage(new URL(`${url}/local`), open())).rejects.toThrow(/own network/);
  await expect(readPage(new URL(`${url}/file`), open())).rejects.toThrow(/https:/);
});

test("large, packed, endless and other answers", async () => {
  const { url } = await serve((req, res) => {
    if (req.url === "/bomb") {
      res.setHeader("content-encoding", "gzip");
      res.end(gzipSync(Buffer.alloc(80 * 1024 * 1024, "a")));
    } else if (req.url === "/endless") {
      const timer = setInterval(() => res.write("b".repeat(1_000_000)), 1);
      res.on("close", () => clearInterval(timer));
    } else if (req.url === "/image") {
      res.setHeader("content-type", "image/png");
      res.end("x");
    } else if (req.url === "/slow") res.write("one");
    else if (req.url === "/gone") res.writeHead(404, { "content-type": "text/plain" }).end("no such page");
    else {
      res.setHeader("content-encoding", "gzip");
      res.setHeader("content-type", "application/json");
      res.end(gzipSync("{\"a\":1}\u202e\u0007"));
    }
  });
  const read = (path: string, signal?: AbortSignal) => readPage(new URL(url + path), open(signal));
  for (const path of ["/bomb", "/endless"]) {
    const { text, cut } = await read(path);
    expect([text.length, cut]).toEqual([5 * 1024 * 1024, true]);
  }
  await expect(read("/image")).rejects.toThrow(/not text \(image\/png\)/);
  expect(await read("/gone")).toMatchObject({ status: 404, text: "no such page" });
  expect((await read("/json")).text).toBe("{\"a\":1}");
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("Stopped by a person.")), 100);
  await expect(read("/slow", controller.signal)).rejects.toThrow("Stopped by a person.");
  await expect(readPage(new URL("http://127.0.0.1:1/"), open())).rejects.toThrow(/could not be reached \(ECONNREFUSED\)/);
});

test("HTML becomes text that a model can use", () => {
  const { title, text } = htmlToText(`<!doctype html><html><head><title>The
    guide</title><style>p{}</style></head><body>
    <nav><a href="/">Home</a></nav>
    <main><h1>Start  here</h1><p>Use <code>run()</code> or <a href="../api#x">the <b>API</b></a>.<br>Then rest.</p>
    <ul><li>one<ul><li>two</li></ul></li><li>three</li></ul>
    <pre><code>if (a &lt; b) {
  go();
}</code></pre>
    <table><tr><th>Name</th><th>Kind</th></tr><tr><td>x</td><td>y</td></tr></table>
    <script>evil()</script><p hidden>hidden words</p><div style="display: none">more <p>hidden</p></div><div aria-hidden="true">and <img src=x> more</div>
    <a href="javascript:alert(1)">click</a> <a href="/pic"><img src="p.png"></a> <img src="q.png" alt="A cat">
    <p>${"Enough words to count as the page itself. ".repeat(6)}</p></main><footer>Legal</footer></body></html>`, BASE);
  expect(title).toBe("The guide");
  expect(text.startsWith([
    "# Start here", "", "Use `run()` or [the API](https://docs.example.com/api#x).", "Then rest.", "",
    "- one", "  - two", "- three", "",
    "```", "if (a < b) {", "  go();", "}", "```", "", "Name | Kind", "x | y", "", "click  [Image: A cat]",
  ].join("\n"))).toBe(true);
  expect(text).not.toMatch(/hidden|evil|more|Home|Legal|javascript/);
  expect(htmlToText("<main></main><p>Only here", BASE).text).toBe("Only here");
  expect(htmlToText("plain & simple", BASE).text).toBe("plain & simple");
});

test("a page made to be slow is not", () => {
  const million = 1_000_000;
  for (const html of [
    "<a href=/x>".repeat(million / 4), "<a href=/x>y</a>".repeat(million / 4), "<div>".repeat(million / 4), " \n".repeat(million), "<pre>" + " ".repeat(million * 3) + "x",
    "[](".repeat(million), "<div hidden>".repeat(million / 6), "<li>x".repeat(million / 4), "<ul>".repeat(20_000) + "<li>x".repeat(million / 10), "</p>".repeat(million / 2),
  ]) {
    const started = performance.now();
    htmlToText(html, BASE);
    expect(performance.now() - started).toBeLessThan(6_000);
  }
}, 40_000);
