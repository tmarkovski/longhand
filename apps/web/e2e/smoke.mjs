/**
 * Headless smoke test: verifies the boot defaults (calligrapher engine,
 * style 2, ribbon stroke, animated sample, empty focused text line), types and writes with both
 * engines and stroke types, replays, restyles, locks a seed, reads the code
 * dialog's snippets, opens the build page, replays a share link both live
 * and from a cold load, and checks ink actually lands on the canvas with
 * no console errors. It also checks style changes write immediately and
 * pending edits never leak into a share link or snippet. It watches the write button's stale-take
 * dot: on when a generative setting (model, legibility, text, locked
 * seed) drifts from the rendered line, off after a write or when the
 * setting drifts back, never for in-place restyles (ink, thickness,
 * stroke, paper, speed).
 *
 *   node e2e/smoke.mjs [baseUrl] [screenshotPath]
 */
import { chromium } from "playwright";

const baseUrl = process.argv[2] ?? "http://localhost:5199";
const screenshotPath = process.argv[3] ?? "smoke.png";

const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
// The share button round-trips through the real clipboard.
const context = await browser.newContext({
  viewport: { width: 1080, height: 720 },
  permissions: ["clipboard-read", "clipboard-write"],
});
const page = await context.newPage();
// The letterhead's star-count fetch must not put the suite at the mercy of
// api.github.com (unauthenticated rate limits in CI; a failed response
// logs a console error the suite would count): serve a canned answer.
await page.route("https://api.github.com/**", (route) =>
  route.fulfill({ json: { stargazers_count: 42 } }),
);
const errors = [];
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});
page.on("pageerror", (error) => errors.push(String(error)));

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

// The canvas bitmap is transparent everywhere the pen hasn't touched (the
// paper color is the card behind it), so opaque pixels are ink regardless
// of the ink color.
async function inkPixels() {
  return page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    const context = canvas.getContext("2d");
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let ink = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 200) ink++;
    }
    return ink;
  });
}

// Model load enables the write button.
const waitForIdle = () =>
  page.waitForFunction(
    () =>
      [...document.querySelectorAll("button")].some(
        (button) => button.textContent.trim() === "write" && !button.disabled,
      ),
    undefined,
    { timeout: 90_000 },
  );

await page.goto(baseUrl);
const writeButton = page.getByRole("button", { name: "write" });
await writeButton.waitFor({ state: "visible" });
await waitForIdle();

// The line starts empty with the caret already on it (fine-pointer devices
// get autofocus), so the whole desktop flow is: load, type, Enter. Typing
// through the keyboard proves the focus, not just the field.
const textBox = page.getByRole("textbox", { name: "text to write" });
if ((await textBox.inputValue()) !== "") fail("text box should start empty");
if (!(await textBox.evaluate((el) => el === document.activeElement)))
  fail("text box should be focused on load");

const play = page.getByRole("button", { name: "play", exact: true });
const clearButton = page.getByRole("button", { name: "clear", exact: true });
const button = (name) => page.getByRole("button", { name, exact: true });
const expectStyle = async (name) => {
  if ((await button(name).getAttribute("aria-pressed")) !== "true")
    fail(`expected ${name} to be selected`);
};
await play.waitFor();
if ((await inkPixels()) < 1000) fail("intro never drew the sample");
await expectStyle("style 2");
await button("export").click();
await page.getByRole("heading", { name: "export" }).waitFor();
await page.keyboard.press("Escape");
await page.getByRole("dialog").waitFor({ state: "detached" });

// Switching quickly and starting to type must retire the earlier samples.
await button("style 6").click();
await button("style 9").click();
await expectStyle("style 9");
await textBox.fill("my line");
if ((await inkPixels()) !== 0) fail("typing should clear the intro");
await clearButton.click();
await button("style 2").click();
await play.waitFor();
await expectStyle("style 2");
if ((await textBox.inputValue()) !== "") fail("preview filled the writing field");
if ((await inkPixels()) < 1000) fail("choosing a style should draw the sample");
await clearButton.click();
await button("thank you so much").waitFor();

// An empty write is a nudge, not an error: unfocused, it aims the caret at
// the line; with the caret already there (the button never steals focus),
// it wags the pen at the margin.
await textBox.evaluate((el) => el.blur());
await writeButton.click();
if (!(await textBox.evaluate((el) => el === document.activeElement)))
  fail("empty write should focus the text line");
await writeButton.click();
if ((await page.locator(".pen-wiggle").count()) !== 1)
  fail("empty write with the caret on the line should wag the pen");

// The clear X is invisible (faded out and disabled) on a blank studio,
// wakes with typed text, blanks the line with one tap — keeping the caret
// on it — then hides again.
if (!(await clearButton.isDisabled())) fail("clear X should be hidden on a blank studio");
await page.keyboard.type("a line of ink, thinking as it goes");
if (!(await clearButton.isEnabled())) fail("typing should wake the clear X");
await clearButton.click();
if ((await textBox.inputValue()) !== "") fail("clear X did not empty the line");
if (!(await clearButton.isDisabled())) fail("clear X should hide once the line is blank");
await page.keyboard.type("a line of ink, thinking as it goes");

// The stale-take dot compares against the rendered line; with no take yet
// there is nothing to be stale against, typed text or not.
const staleDot = page.locator(".take-stale-dot");
const expectDot = async (want, label) => {
  if ((await staleDot.count()) !== (want ? 1 : 0))
    fail(`stale dot should be ${want ? "on" : "off"} ${label}`);
};
await expectDot(false, "before the first take");

// Open the fine controls and leave them open for the run.
await page.getByRole("button", { name: /^options/ }).click();

// The model picker is a segmented radio toggle, like stroke and legibility.
const selectEngine = async (label) => {
  await page.getByRole("radio", { name: label, exact: true }).click();
};

// The actual seed field stays in the options panel.
const takeSeed = async () => {
  const options = page.getByRole("button", { name: /^options/ });
  if ((await options.getAttribute("aria-expanded")) === "false") await options.click();
  return page.getByLabel("seed", { exact: true }).inputValue();
};

// Boot defaults: calligrapher engine, style 2, ribbon stroke.
const calligrapherChecked = await page
  .getByRole("radio", { name: "calligrapher", exact: true })
  .getAttribute("aria-checked");
if (calligrapherChecked !== "true") fail("default model is not calligrapher");
await expectStyle("style 2");
const ribbonChecked = await page
  .getByRole("radio", { name: "ribbon", exact: true })
  .getAttribute("aria-checked");
if (ribbonChecked !== "true") fail("default stroke is not ribbon");

// Write with the boot defaults — Enter in the text line presses write.
// The play button appears when the animation is finished.
await textBox.press("Enter");
await play.waitFor();
const calligrapherRibbonInk = await inkPixels();

// Stroke type: flip the finished line to the pen look and back —
// in-place repaints, no rewrite.
await page.getByRole("radio", { name: "pen", exact: true }).click();
await page.waitForTimeout(500);
const calligrapherPenInk = await inkPixels();
await page.getByRole("radio", { name: "ribbon", exact: true }).click();
await page.waitForTimeout(500);
// Stroke restyles the line in place, so it never trips the stale dot.
await expectDot(false, "after a stroke flip");

// Play on a finished line rewinds and animates it again: shortly after
// clicking there should be some ink, but much less than the finished line,
// and the seed must not change (same take). (Mid-write the same button
// reads "pause".)
const seedBeforeReplay = await takeSeed();
await page.getByRole("button", { name: "play", exact: true }).click();
await page.waitForTimeout(700);
const replayInk = await inkPixels();
if (replayInk <= 0 || replayInk >= calligrapherRibbonInk * 0.8)
  fail(`replay did not restart the animation (${replayInk} vs ${calligrapherRibbonInk})`);
if ((await takeSeed()) !== seedBeforeReplay)
  fail("replay changed the seed — it should reuse the same take");

// Engine switch: the graves model loads (3.6 MB), the style picker
// re-populates, and its null style (freehand) is the default.
await selectEngine("longhand");
await waitForIdle();
// The calligrapher's line is still on the paper but the model pick has
// drifted from it — the dot says a rewrite is needed to catch up.
await expectDot(true, "after switching model under a rendered take");
await expectStyle("freehand");
await writeButton.click();
await play.waitFor();
const freehandInk = await inkPixels();
await expectDot(false, "after the freehand write");

// Both the featured buttons and the full picker write the current
// text immediately. A comparison should keep the previous seed.
const beforeStyle = await takeSeed();
await button("style 2").click();
await expectStyle("style 2");
await button("browse all 14").click();
await page.getByRole("option", { name: "style 10", exact: true }).click();
await expectStyle("style 10");
await play.waitFor();
if ((await takeSeed()) !== beforeStyle) fail("a style preview changed the seed");
const styledInk = await inkPixels();
await expectDot(false, "after the styled write");
if ((await takeSeed()) === seedBeforeReplay)
  fail("write reused the previous seed — every write should reshuffle");

// Ink settings restyle the finished line without a rewrite: pick teal and
// max thickness, then confirm the repaint kept — and fattened — the ink.
await page.getByRole("radio", { name: "ink color: teal" }).click();
await page.getByLabel("thickness").press("End");
await page.waitForTimeout(1_000);
const restyledInk = await inkPixels();
await expectDot(false, "after ink and thickness restyles");

// The dot is a diff, not a sticky flag: drift legibility away and back
// and it goes out on its own.
await page.getByRole("radio", { name: "high" }).click();
await expectDot(true, "after changing legibility");
await page.getByRole("radio", { name: "normal" }).click();
await expectDot(false, "after changing legibility back");

// And back: the calligrapher engine is cached, so this is instant.
await selectEngine("calligrapher");
await waitForIdle();
await expectDot(true, "after switching back to calligrapher");

// Seed locking: typing a seed closes the chain-link lock, and a write
// keeps the seed.
await page.getByLabel("seed", { exact: true }).fill("12345");
const lockPressed = await page
  .getByRole("button", { name: "lock seed" })
  .getAttribute("aria-pressed");
if (lockPressed !== "true") fail("typing a seed did not lock it");
await writeButton.click();
await play.waitFor();
if ((await takeSeed()) !== "12345") fail("pinned write did not keep the seed");
await expectDot(false, "after the pinned write");

// Share and the code panel describe the visible writing, even if the user
// is already editing the field or adjusting the locked seed for a new take.
const writtenText = await textBox.inputValue();
await textBox.fill("the next line");
await page.getByLabel("seed", { exact: true }).fill("98765");
await expectDot(true, "while editing a draft");
await page.getByRole("button", { name: "share this take" }).click();
const sharedUrl = await page.evaluate(() => navigator.clipboard.readText());
const sharedParams = new URLSearchParams(new URL(sharedUrl).hash.split("?")[1]);
if (
  !sharedUrl.includes("#/write?") ||
  sharedParams.get("seed") !== "12345" ||
  sharedParams.get("text") !== writtenText
)
  fail(`share link looks wrong: ${sharedUrl}`);

// The code dialog (the </> button on the paper, next to export) emits the
// current take for both SDKs, seed included.
await page.getByRole("button", { name: "use in your app" }).click();
const codeDialog = page.getByRole("dialog");
const tsSnippet = await codeDialog.locator("pre").innerText();
if (
  !tsSnippet.includes("seed: 12345,") ||
  !tsSnippet.includes("CalligrapherModel") ||
  !tsSnippet.includes(writtenText)
)
  fail("web snippet does not carry the pinned take");
await codeDialog.getByRole("radio", { name: "Swift" }).click();
const swiftSnippet = await codeDialog.locator("pre").innerText();
if (!swiftSnippet.includes("seed: 12345") || !swiftSnippet.includes("import InkCalligrapher"))
  fail("swift snippet does not carry the pinned take");
await page.keyboard.press("Escape");
await codeDialog.waitFor({ state: "detached" });

await textBox.fill(writtenText);
await page.getByLabel("seed", { exact: true }).fill("12345");
await expectDot(false, "after restoring the rendered settings");
await page.screenshot({ path: screenshotPath, fullPage: true });

// The platform choice lives in App, not the dialog, so it survives the
// rewrite that unmounts the dialog while the worker generates.
await writeButton.click();
await play.waitFor();
await page.getByRole("button", { name: "use in your app" }).click();
const swiftChecked = await codeDialog
  .getByRole("radio", { name: "Swift" })
  .getAttribute("aria-checked");
if (swiftChecked !== "true") fail("platform choice did not survive a rewrite");

// Navigating to the guide from inside the dialog must close it (the
// dialog is portaled above the hash router, so nothing else would — a
// stale modal would blanket the guide) and keep the dialed-in take
// (the studio stays mounted, hidden), or the dialog's own guide link
// would destroy the seed it tells users to carry into their app.
const inkBeforeGuide = await inkPixels();
await codeDialog.getByRole("link", { name: "full setup guide" }).click();
await codeDialog.waitFor({ state: "detached", timeout: 5_000 });
await page.getByRole("heading", { name: "Build with Longhand" }).waitFor({ timeout: 5_000 });
await page.getByRole("link", { name: "studio", exact: true }).first().click();
await page
  .getByRole("heading", { name: "Build with Longhand" })
  .waitFor({ state: "detached", timeout: 5_000 });
if ((await takeSeed()) !== "12345")
  fail("returning from the build page lost the pinned take");
// The repaint after the studio remounts is async (ResizeObserver refit),
// and the take may still be mid-animation, redrawn from scratch each
// frame — a single instantaneous read races both and used to flake.
// Poll: the ink only has to come back, not be there this very frame.
let returnedInk = 0;
for (let i = 0; i < 10 && returnedInk < inkBeforeGuide * 0.9; i++) {
  returnedInk = await inkPixels();
  if (returnedInk < inkBeforeGuide * 0.9) await page.waitForTimeout(300);
}
if (returnedInk < inkBeforeGuide * 0.9)
  fail(`returning from the build page lost the canvas ink (${returnedInk} vs ${inkBeforeGuide})`);

// The build page also deep-links (hash route on a cold load).
await page.goto(`${baseUrl}/#/build`);
await page.getByRole("heading", { name: "Build with Longhand" }).waitFor({ timeout: 10_000 });

// Opening the share link writes the take hands-off: settings restored, the
// promised write fired with the pinned seed, and the launcher hash cleaned
// off the address bar afterwards.
const expectSharedTake = async (label) => {
  await waitForIdle();
  await play.waitFor();
  if ((await textBox.inputValue()) !== "a line of ink, thinking as it goes")
    fail(`${label}: share link did not restore the text`);
  if ((await takeSeed()) !== "12345")
    fail(`${label}: share link did not replay the pinned seed`);
  if ((await inkPixels()) < 1000) fail(`${label}: share link did not write the line`);
  if (page.url().includes("#/write")) fail(`${label}: share link should clean its hash`);
};

// Live: from the build page this is a same-document hash navigation, the
// path a link clicked (or pasted) inside the running app takes.
await page.goto(sharedUrl);
await expectSharedTake("live");

// Cold: a full page load with the #/write hash, the path a link opened in
// a fresh tab takes.
await page.goto("about:blank");
await page.goto(sharedUrl);
await expectSharedTake("cold load");

// The clear X also wipes a rendered take: the line empties at once, the
// ink fades out (canvas opacity), and the bitmap wipe lands only after
// the fade — so poll for the blank paper instead of expecting it now.
await page.getByRole("button", { name: "clear", exact: true }).click();
if ((await textBox.inputValue()) !== "") fail("clear X did not empty the replayed text");
let clearedInk = await inkPixels();
for (let i = 0; i < 10 && clearedInk !== 0; i++) {
  await page.waitForTimeout(150);
  clearedInk = await inkPixels();
}
if (clearedInk !== 0) fail("clear X did not blank the paper");
if (!(await page.getByRole("button", { name: "clear", exact: true }).isDisabled()))
  fail("clear X should hide after wiping the take");

// A fresh visit on a small screen should fit the controls. With reduced
// motion the sample is complete immediately, and replay remains available.
await page.emulateMedia({ reducedMotion: "reduce" });
await page.setViewportSize({ width: 320, height: 660 });
await page.reload();
await play.waitFor();
if ((await inkPixels()) < 500) fail("reduced-motion sample is blank");
await button("export").click();
const exportDialog = page.getByRole("dialog", { name: "export" });
await exportDialog.waitFor();
if (await exportDialog.evaluate((dialog) => dialog.scrollWidth > dialog.clientWidth))
  fail("export dialog overflows at 320px");
await page.keyboard.press("Escape");
await exportDialog.waitFor({ state: "detached" });
await page.getByRole("button", { name: /^options/ }).click();
const customInk = page.getByLabel("ink color: custom");
await customInk.waitFor();
if (await customInk.evaluate((input) => input.getBoundingClientRect().right > innerWidth - 16))
  fail("ink swatches extend beyond the options panel");

await browser.close();

console.log(`calligrapher pen ink:    ${calligrapherPenInk}`);
console.log(`calligrapher ribbon ink: ${calligrapherRibbonInk}`);
console.log(`replay partial ink:      ${replayInk}`);
console.log(`freehand ink pixels:     ${freehandInk}`);
console.log(`styled ink pixels:       ${styledInk}`);
console.log(`restyled ink pixels:     ${restyledInk}`);
if (errors.length > 0) {
  console.error("console errors:", errors);
  process.exit(1);
}
if (
  calligrapherPenInk < 1000 ||
  calligrapherRibbonInk < 1000 ||
  freehandInk < 1000 ||
  styledInk < 1000
)
  fail("canvas looks empty — expected at least 1000 ink pixels");
if (restyledInk <= styledInk) fail("thickness change did not fatten the ink");
console.log("smoke test passed");
