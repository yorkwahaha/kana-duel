/* global document, navigator, innerWidth, innerHeight, window, currentQ */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import process from "node:process";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";

let browser, server, url;
before(async () => {
  server = spawn(process.execPath, ["scripts/serve-local.mjs", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await once(server.stdout, "data");
  url = line.toString().match(/http:\/\/\S+/)[0];
  browser = await chromium.launch({ channel: process.env.KANA_BROWSER_CHANNEL });
});
after(async () => { try { await browser?.close(); } finally { server?.kill(); } });

async function openGame(t, viewport = { width: 390, height: 844 }) {
  const context = await browser.newContext({ viewport, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
  t.after(() => context.close());
  await context.route(/^https:\/\//, route => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  return page;
}

test("unavailable listening cues offer a retry and a change without recording a mistake", async t => {
  const page = await openGame(t);
  await page.evaluate(() => { window.speakQuestionAudio = async () => false; });
  await page.locator("#btn-mode-practice").click();
  await page.getByRole("button", { name: "換題（不計分）" }).waitFor();
  await page.locator("#btn-practice-skip").click();
  assert.equal(await page.locator("#progress-text").textContent(), "2 / 12");
  assert.equal(await page.evaluate(() => window.KanaLearning.summary().attempts), 0);
  await page.evaluate(() => { window.speakQuestionAudio = async () => true; });
  await page.locator("#btn-listen").click();
  await page.getByRole("button", { name: "略過", exact: true }).waitFor();
  await page.locator("#btn-practice-skip").click();
  assert.equal(await page.evaluate(() => window.KanaLearning.summary().wrongCount), 1);
});

test("offline first practice shows a Chinese prompt when no recordings are cached", async t => {
  const page = await openGame(t);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.context().setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#btn-mode-practice").click();
  await page.locator('#screen-practice:not([aria-busy="true"])').waitFor();
  assert.equal(await page.locator("#q-title").textContent(), await page.evaluate(() => currentQ().zh));
});

test("a stale playback failure cannot disable a question after a successful retry", async t => {
  const page = await openGame(t);
  await page.evaluate(() => {
    window.speakQuestionAudio = () => new Promise(resolve => { window.finishFirstPlayback = resolve; });
  });
  await page.locator("#btn-mode-practice").click();
  await page.waitForFunction(() => !!window.finishFirstPlayback);
  await page.evaluate(() => { window.speakQuestionAudio = async () => true; });
  await page.locator("#btn-listen").click();
  await page.evaluate(() => window.finishFirstPlayback(false));
  assert.equal(await page.locator("#btn-submit").isEnabled(), true);
  assert.equal(await page.locator("#practice-audio-status").textContent(), "");
});

test("muting the voice offers a written prompt for the same question", async t => {
  const page = await openGame(t);
  await page.locator("#btn-settings").click();
  await page.locator("#setting-voice").fill("0");
  await page.locator("#setting-voice").dispatchEvent("change");
  await page.locator("#settings-dialog button").first().click();
  await page.locator("#btn-mode-practice").click();
  await page.locator("#btn-practice-zh").click();
  assert.equal(await page.locator("#q-title").textContent(), await page.evaluate(() => currentQ().zh));
  assert.equal(await page.locator("#btn-submit").isEnabled(), true);
});

test("offline practice uses a previously heard question after reopening the app", async t => {
  const page = await openGame(t);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.locator("#btn-mode-practice").click();
  await page.waitForFunction(() => document.getElementById("tts-boot").textContent.includes("本地題目"));
  const heard = await page.evaluate(() => currentQ().id);
  await page.context().setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#btn-mode-practice").click();
  await page.locator('#screen-practice:not([aria-busy="true"])').waitFor();
  assert.equal(await page.evaluate(() => currentQ().id), heard);
  assert.equal(await page.locator("#progress-text").textContent(), "1 / 1");
});

test("solo results display a single upright card", async t => {
  const page = await openGame(t);
  await page.locator("#btn-learning").click();
  await page.locator("#btn-learning-zh").click();
  for (let i = 0; i < 12; i++) await page.locator("#btn-practice-skip").click();
  await page.locator("#screen-result").waitFor();
  assert.equal(await page.locator(".result-card:visible").count(), 1);
  assert.equal(await page.locator(".result-face.p1").isVisible(), true);
});

test("landscape local duel keeps both players' tiles and submit buttons tappable", async t => {
  const page = await openGame(t, { width: 844, height: 390 });
  await page.locator("#btn-mode-battle").click();
  await page.locator("#opt-battle-mode").selectOption("zh-race");
  await page.evaluate(() => {
    const shuffle = window.shuffle;
    window.shuffle = entries => shuffle(entries).sort((a, b) => (b.kanaSequence?.length || 0) - (a.kanaSequence?.length || 0));
  });
  for (const seat of [1, 2]) await page.locator(`[data-char-ready="${seat}"]`).click();
  await page.locator("#screen-battle").waitFor();
  await page.locator("#vs-stage.show").waitFor({ state: "hidden" });
  for (const viewport of [{ width: 844, height: 390 }, { width: 568, height: 320 }, { width: 1024, height: 768 }]) {
    await page.setViewportSize(viewport);
    const covered = await page.locator("#screen-battle .tile, #btn-submit-1, #btn-submit-2").evaluateAll(elements =>
      elements.filter(el => {
        const r = el.getBoundingClientRect();
        return r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth ||
          !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }).map(el => el.id || el.textContent));
    assert.deepEqual(covered, [], JSON.stringify(viewport));
  }
});
