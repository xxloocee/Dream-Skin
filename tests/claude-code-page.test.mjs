import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildClaudeMainSource } from "../runtime/claude-renderer.mjs";

async function inspect(target, url, frames = []) {
  const window = {};
  window.top = window;
  const page = {
    getURL: () => url,
    getType: () => "window",
    isDestroyed: () => false,
    executeJavaScript: source => vm.runInNewContext(source, {
      location: new URL(url), window,
      matchMedia: () => ({ matches: false }),
      getComputedStyle: frame => ({ visibility: frame.visibility }),
      document: {
        body: { matches: () => false },
        querySelector: selector => ["#root .agy-shell", "main.dframe-content", "aside.dframe-sidebar", ".dframe-root"].includes(selector),
        querySelectorAll: () => frames,
      },
    }),
  };
  const electron = { app: {}, webContents: { getAllWebContents: () => [page] } };
  const result = await vm.runInNewContext(buildClaudeMainSource("inspect", null, null, target), { URL, require: () => electron });
  return result.results[0]?.renderer;
}

test("Mac recognizes the desktop Code page with its hidden blank frame", async () => {
  const frame = { tagName: "IFRAME", contentDocument: { URL: "about:blank" }, visibility: "hidden", hasAttribute: () => false };
  const url = "https://claude.ai/epitaxy";
  assert.equal(await inspect("claude-macos", url, [frame]), "removed");
  assert.equal(await inspect("claude-macos", url, [{ ...frame, visibility: "visible" }]), "unavailable");
  assert.equal(await inspect("claude-macos", url, [{ ...frame, hasAttribute: key => key === "src" }]), "unavailable");
  assert.equal(await inspect("claude-macos", "https://claude.ai/chat"), undefined);
  assert.equal(await inspect("claude-macos", "https://example.org/epitaxy"), undefined);
  assert.equal(await inspect("claude", url), undefined);
  assert.equal(await inspect("claude", "app://localhost/epitaxy"), "removed");
  assert.equal(await inspect("claude", "app://localhost/epitaxy", [frame]), "unavailable");
});

test("AntiGravity accepts its HTTP loopback page and stays restricted to loopback", async () => {
  assert.equal(await inspect("antigravity", "http://127.0.0.1:61539/c/session"), "removed");
  assert.equal(await inspect("antigravity", "https://127.0.0.1:61539/c/session"), "removed");
  assert.equal(await inspect("antigravity", "http://localhost:61539/c/session"), undefined);
  assert.equal(await inspect("antigravity", "http://192.168.1.10:61539/c/session"), undefined);
  assert.equal(await inspect("antigravity", "file:///app/index.html"), undefined);
});
