import { chromium } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";

const ARTIFACT_DIR = "artifacts";

const memberId = process.env.IG_MEMBER_ID ?? process.env.IG_USERNAME ?? "";
const pin = process.env.IG_PIN ?? process.env.IG_PASSWORD ?? "";
const loginUrl = process.env.LOGIN_URL ?? "https://www.wrexhamgolfclub.co.uk/login.php";

await main();

async function main() {
  if (!memberId || !pin) throw new Error("Missing IG_MEMBER_ID/IG_PIN secrets.");
  await fs.mkdir(ARTIFACT_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ timezoneId: "Europe/London", viewport: { width: 1440, height: 1200 } });
  const page = await context.newPage();

  try {
    await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await dismissCookieBanner(page);

    const memberField = page.locator("#memberid");
    const pinField = page.locator("#pin");
    if (await waitVisible(memberField, 10000)) {
      await memberField.fill(memberId);
      await pinField.fill(pin);
      await Promise.all([
        page.waitForLoadState("domcontentloaded").catch(() => {}),
        page.locator('input[type="submit"][value="Login"], button:has-text("Login")').first().click(),
      ]);
    }
    await dismissCookieBanner(page);

    await gotoWithConsent(page, "https://www.wrexhamgolfclub.co.uk/diary.php");
    console.log("Current URL:", page.url());
    await savePageDiagnostics(page, "diary-page");
    await page.screenshot({ path: path.join(ARTIFACT_DIR, "diary-page.png"), fullPage: true });
    const diaryText = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
    console.log("--- DIARY BODY TEXT (first 4000 chars) ---");
    console.log(diaryText.slice(0, 4000));

    for (const gridDate of (process.env.GRID_DATES ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
      const gridUrl = `https://www.wrexhamgolfclub.co.uk/memberbooking/?date=${gridDate}&course=779&group=1`;
      await gotoWithConsent(page, gridUrl);
      console.log(`Current URL (grid ${gridDate}):`, page.url());
      const label = `grid-${gridDate.replace(/[^0-9]/g, "")}`;
      await savePageDiagnostics(page, label);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, `${label}.png`), fullPage: true });
    }

    for (const editId of (process.env.EDIT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
      const editUrl = `https://www.wrexhamgolfclub.co.uk/member_teetime.php?edit=${editId}`;
      await gotoWithConsent(page, editUrl);
      console.log(`Current URL (edit ${editId}):`, page.url());
      await savePageDiagnostics(page, `edit-${editId}-page`);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, `edit-${editId}-page.png`), fullPage: true });
      const editText = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
      console.log(`--- EDIT ${editId} BODY TEXT (first 3000 chars) ---`);
      console.log(editText.slice(0, 3000));
    }
  } finally {
    await browser.close();
  }
}

async function gotoWithConsent(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await dismissCookieBanner(page);
  const acceptLink = page.getByRole("link", { name: "I accept this code of conduct" });
  if (await waitVisible(acceptLink, 1000)) {
    await Promise.all([
      page.waitForLoadState("domcontentloaded").catch(() => {}),
      acceptLink.click(),
    ]);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
    await dismissCookieBanner(page);
  }
}

async function dismissCookieBanner(page) {
  for (const name of [/accept/i, /agree/i, /close/i, /ok/i]) {
    const button = page.getByRole("button", { name }).first();
    if (await waitVisible(button, 300)) {
      await button.click().catch(() => {});
      return;
    }
  }
}

async function waitVisible(locator, timeoutMs = 1000) {
  return locator.waitFor({ state: "visible", timeout: timeoutMs }).then(() => true).catch(() => false);
}

async function savePageDiagnostics(page, label) {
  const diagnostics = await page.evaluate(() => ({
    url: window.location.href,
    title: document.title,
    bodyText: document.body?.innerText?.slice(0, 8000) || "",
    controls: Array.from(document.querySelectorAll("button, input, a"))
      .filter((element) => {
        const style = window.getComputedStyle(element);
        return style && style.display !== "none" && style.visibility !== "hidden";
      })
      .slice(0, 300)
      .map((element) => ({
        tag: element.tagName.toLowerCase(),
        type: element.getAttribute("type") || "",
        text: element.innerText || element.getAttribute("value") || element.getAttribute("aria-label") || element.getAttribute("title") || "",
        href: element.getAttribute("href") || "",
        name: element.getAttribute("name") || "",
        id: element.getAttribute("id") || "",
        className: element.getAttribute("class") || "",
        onclick: element.getAttribute("onclick") || "",
      })),
  }));
  await fs.writeFile(path.join(ARTIFACT_DIR, `${label}.json`), JSON.stringify(diagnostics, null, 2), "utf8");
}
