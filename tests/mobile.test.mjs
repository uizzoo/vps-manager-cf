import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../web/app.css", import.meta.url), "utf8");

test("手机端：viewport 带 viewport-fit，并有 theme-color", () => {
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/);
  assert.match(html, /name="theme-color"/);
});

test("手机端：顶栏副标题在窄屏隐藏（topbar-sub）", () => {
  assert.match(html, /class="muted topbar-sub"/);
  assert.match(css, /\.topbar-sub \{ display: none; \}/);
});

test("手机端：用 100dvh 兜底移动浏览器地址栏", () => {
  assert.match(css, /height: 100vh; height: 100dvh;/);
  assert.match(css, /min-height: 100vh; min-height: 100dvh;/);
});

test("手机端：响应式段落在文件末尾（否则基础规则会盖掉覆盖）", () => {
  const media = css.indexOf("@media (max-width: 820px)");
  const logBox = css.indexOf(".log-box { min-height: 190px; }");
  assert.ok(media > 0, "缺少 820px 断点");
  assert.ok(logBox > 0, "缺少基础 .log-box 规则");
  assert.ok(media > logBox, "响应式段必须在基础规则之后");
  assert.ok(css.trimEnd().endsWith("}"), "文件应以响应式块收尾");
  assert.equal(css.includes("@media (max-width: 900px)"), false, "旧的 900px 断点应已移除");
});

test("手机端：输入框 16px 防 iOS 聚焦缩放，点按目标不小于 34px", () => {
  assert.match(css, /input\[type=text\], input\[type=password\], input\[type=number\], select, textarea \{/);
  assert.match(css, /font-size: 16px;\s*padding: 11px 12px;\s*min-height: 44px;/);
  assert.match(css, /\.btn \{ min-height: 42px;/);
  assert.match(css, /\.btn\.small \{ min-height: 34px;/);
  assert.match(css, /\.term-line input \{ min-width: 0; width: 100%; min-height: 40px; \}/);
});

test("手机端：标签栏变成固定在底部的五项导航，图标用 mask 绘制", () => {
  assert.match(css, /\.tabs \{\s*position: fixed;/);
  assert.match(css, /grid-template-columns: repeat\(5, 1fr\);/);
  assert.match(css, /\.tab \{[\s\S]*?min-height: 52px;/);
  assert.match(css, /border-top: 1px solid var\(--line\);\s*border-bottom: 0;/);
  assert.doesNotMatch(css, /position: sticky/, "旧的吸顶写法应已移除");
  for (const tab of ["deploy", "nodes", "files", "terminal", "info"]) {
    assert.match(css, new RegExp('\\.tab\\[data-tab="' + tab + '"\\]::before \\{ -webkit-mask-image: url\\("data:image/svg\\+xml,'), "缺少 " + tab + " 的图标");
  }
  assert.match(css, /\.tab\.active::before \{ color: var\(--accent\); \}/);
});

test("手机端：内容给底部导航留出空隙，提示浮在导航之上", () => {
  assert.match(css, /padding: 12px 12px calc\(96px \+ env\(safe-area-inset-bottom\)\);/);
  assert.match(css, /\.toast \{ left: 12px; right: 12px; bottom: calc\(88px \+ env\(safe-area-inset-bottom\)\); max-width: none; \}/);
});

test("手机端：单列布局、横向滚动的 VPS 卡带与底部抽屉弹窗", () => {
  assert.match(css, /\.main \{ grid-template-columns: 1fr; grid-template-rows: auto 1fr; \}/);
  assert.match(css, /#vpsList \{\s*display: flex;\s*gap: 8px;\s*overflow-x: auto;/);
  assert.match(css, /\.vps-card \{[\s\S]*?scroll-snap-align: start;/);
  assert.match(css, /\.modal-back \{ padding: 0; align-items: flex-end; \}/);
  assert.match(css, /border-radius: 18px 18px 0 0;/);
  assert.match(css, /\.modal::before \{[\s\S]*?background: #32404f;/, "缺少抽屉把手");
});

test("手机端：刘海与安全区留白", () => {
  assert.match(css, /env\(safe-area-inset-top\)/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
});

const js = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");

test("端口输入：TCP / UDP 两栏，协议按展示顺序对应", () => {
  assert.match(js, /data-proto-group=\"tcp\"/);
  assert.match(js, /data-proto-group=\"udp\"/);
  assert.match(js, /data-proto-group=\"argo\"/);
  assert.match(js, /id=\"depTcp\"/);
  assert.match(js, /id=\"depUdp\"/);
  assert.ok(js.includes("orderedProtocols(protocols, selected).map"));
  assert.match(css, /\.proto-groups /);
  assert.doesNotMatch(js, /data-port-block/);
  assert.doesNotMatch(js, /data-port-input/);
});
