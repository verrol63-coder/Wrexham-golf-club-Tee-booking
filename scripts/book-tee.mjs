
import { chromium } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";
import {
  normalizeHumanText,
  partnerSearchTerm,
  firstInitialRangeLabel,
  isConfirmationText,
  isProvisionalBookingText,
  playerNameLooksPresent,
  allPartnerNamesPresent,
  isPartnerDetailsComplete,
  classifyPartnerCandidate,
} from "./lib/matching.mjs";
import {
  two,
  normalizeTime,
  parseClock,
  parseWeekdays,
  parsePlayerNames,
  parseOptionalInteger,
  isoToDdMmYyyy,
  escapeRegex,
  isInBookingWindow,
} from "./lib/time.mjs";

const TIME_ZONE = "Europe/London";
const ARTIFACT_DIR = "artifacts";

const config = {
  bookingUrl: env("BOOKING_URL", "https://www.wrexhamgolfclub.co.uk/memberbooking/"),
  loginUrl: env("LOGIN_URL", "https://www.wrexhamgolfclub.co.uk/login.php"),
  memberId: env("IG_MEMBER_ID", env("IG_USERNAME", env("IG_LOGIN", ""))),
  pin: env("IG_PIN", env("IG_PASSWORD", "")),
  primaryTime: normalizeTime(env("PRIMARY_TEE_TIME", "07:50")),
  secondaryTime: normalizeTime(env("SECONDARY_TEE_TIME", "08:30")),
  fallbackWindowStart: normalizeTime(env("FALLBACK_WINDOW_START", "")),
  fallbackWindowEnd: normalizeTime(env("FALLBACK_WINDOW_END", "")),
  players: parsePlayerNames(env("PLAYER_NAMES", "Verrol Skerritt|Richard Roberts|Dean Holmes|Eddie Buckley")),
  courseId: env("COURSE_ID", "779"),
  groupId: env("GROUP_ID", "1"),
  dryRun: flag("DRY_RUN"),
  requireBookingWindow: flag("REQUIRE_BOOKING_WINDOW", true),
  bookingWeekdays: parseWeekdays(env("BOOKING_WEEKDAYS", "Sun")),
  targetDaysAhead: parseOptionalInteger(env("TARGET_DAYS_AHEAD", "")),
  waitForLogin: flag("WAIT_FOR_LOGIN", true),
  loginAt: env("LOGIN_AT", "18:59"),
  waitFor1900: flag("WAIT_FOR_1900", true),
  targetDate: env("TARGET_DATE", ""),
  bookingEditId: env("BOOKING_EDIT_ID", ""),
};

let submittedSlot = "";
// A GDPR cookie choice is stored in a cookie for the rest of this browser
// session, so once dismissed it structurally cannot reappear - unlike the
// Code of Conduct gate, which genuinely does reappear on later navigations.
// Skipping the repeat check saves up to ~1.2s (4 button patterns x 300ms) on
// every single reload, including the one right after the 19:00 release.
let cookieBannerHandled = false;
const TAKEN_WHILE_VIEWING = /booked whilst you were viewing|return to the tee times and try again/i;

const candidateTimes = [config.primaryTime, config.secondaryTime].filter(Boolean);

// Keep the last log lines so a failure can be published as a GitHub
// annotation: annotations are readable on the public run page and API
// without signing in, unlike the raw job log.
const recentLog = [];
const originalLog = console.log.bind(console);
console.log = (...args) => {
  recentLog.push(args.map(String).join(" "));
  if (recentLog.length > 80) recentLog.shift();
  originalLog(...args);
};

await main().catch((error) => {
  const escape = (text) => String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  originalLog(`::error title=Booking failed::${escape(error.message)}`);
  originalLog(`::warning title=Last log lines before failure::${escape(recentLog.join("\n"))}`);
  originalLog(error.stack || error.message);
  process.exitCode = 1;
});

async function main() {
  validateConfig();
  await fs.mkdir(ARTIFACT_DIR, { recursive: true });

  const now = londonNow();
  if (config.requireBookingWindow && !isInBookingWindow(now, config.bookingWeekdays)) {
    console.log(
      `Outside booking window in ${TIME_ZONE}: ${now.weekday} ${two(now.hour)}:${two(now.minute)}. Exiting without booking.`
    );
    return;
  }

  const targetDateIso = config.targetDate || defaultTargetDateIso(now);
  const targetDateParam = isoToDdMmYyyy(targetDateIso);
  const gridUrl = buildBookingUrl(targetDateParam);

  console.log(`Target date: ${targetDateIso}`);
  console.log(`Preferred times: ${candidateTimes.join(", ")}`);
  if (config.fallbackWindowStart && config.fallbackWindowEnd) {
    console.log(`Fallback window if preferred times are gone: ${config.fallbackWindowStart}-${config.fallbackWindowEnd}`);
  }
  console.log(`Players: ${config.players.join(", ")}`);
  console.log(config.dryRun ? "DRY_RUN=true: final submit will not be clicked." : "DRY_RUN=false: booking will be submitted if the expected form is reached.");

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    timezoneId: TIME_ZONE,
    viewport: { width: 1440, height: 1200 },
  });
  const page = await context.newPage();

  try {
    if (config.waitForLogin) {
      await waitUntilLocalClock(config.loginAt, "login");
    }

    await loginAsMember(page);

    if (config.bookingEditId) {
      const editUrl = buildEditBookingUrl(config.bookingEditId);
      console.log(`Completing partner details for existing booking ${config.bookingEditId}.`);
      await page.goto(editUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
      await dismissCookieBanner(page);
      if (await acceptCodeOfConductIfPresent(page)) {
        await page.goto(editUrl, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
        await dismissCookieBanner(page);
      }

      await completePartnerDetails(page, config.primaryTime || "booking", config.players);
      const readyText = await confirmationCheckText(page);
      const finishClicked = await finishPartnerDetailsIfPresent(page, readyText, config.players);
      await saveScreenshot(page, `partners-complete-${(config.primaryTime || "booking").replace(":", "")}.png`);

      const completedText = await confirmationCheckText(page);
      if (finishClicked || isPartnerDetailsComplete(completedText, config.players)) {
        console.log(`Partner details appear complete for existing booking ${config.bookingEditId}.`);
        return;
      }

      await savePageDiagnostics(page, "existing-booking-partners-incomplete").catch(() => {});
      throw new Error(`Entered partner details for existing booking ${config.bookingEditId}, but the page still did not look complete.`);
    }

    await page.goto(gridUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await dismissCookieBanner(page);

    // The site gates the booking area behind a one-time "Tee Time Booking Code of
    // Conduct" consent page (ttbconsent.php) for a fresh session. If we land there,
    // accept it and go back to the grid we actually wanted.
    if (await acceptCodeOfConductIfPresent(page)) {
      await page.goto(gridUrl, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
      await dismissCookieBanner(page);
    }

    // DIAGNOSTIC: capture what the tee sheet grid actually looks like before release.
    await captureGridDiagnostics(page, "grid-before-release");
    const bookLinksBeforeRelease = await page.locator('a.inlineBooking[href*="book="]').count().catch(() => 0);
    console.log(`[${ts()}] Book links on grid before release: ${bookLinksBeforeRelease}.`);

    let pageIsOnGrid = true;

    if (config.waitFor1900) {
      await waitUntilLocalClock("19:00", "booking window");

      // Re-load the grid fresh right after release, since slots may only render as
      // live, clickable links once the booking window actually opens.
      console.log(`[${ts()}] Reloading grid immediately after release.`);
      // "commit" (response headers received) instead of "domcontentloaded" (full
      // page parsed): on the real 6 Dec 2026 run this single reload took 4.2s of
      // domcontentloaded wait before we could even check for the slot, and lost
      // 08:40 to another member's submit by about a second. waitVisible() below
      // already does its own element-level wait/retry, so it does not need the
      // page to be fully parsed first - only for navigation to have started.
      await page.goto(gridUrl, { waitUntil: "commit", timeout: 30000 }).catch(() => {});
      await dismissCookieBanner(page);
      if (await acceptCodeOfConductIfPresent(page)) {
        await page.goto(gridUrl, { waitUntil: "commit", timeout: 30000 }).catch(() => {});
        await dismissCookieBanner(page);
      }
      // The site does not always show the new "Book" links at exactly 19:00:00
      // (server clock / cache lag). Previously one reload at 19:00:00 found no
      // links, every slot was judged "taken", and the run gave up by 19:00:17
      // (1 Nov and 8 Nov failures). Keep reloading until the release is visible.
      await waitForRelease(page, gridUrl, bookLinksBeforeRelease);
      // Best-effort only - fire without awaiting so a slow screenshot can never
      // cost us time in the window that matters most.
      captureGridDiagnostics(page, "grid-after-release").catch(() => {});
      pageIsOnGrid = true;
    }

    // Each candidate/fallback time gets its own try/catch: previously a single
    // thrown error anywhere in this loop (an unexpected page state, a DOM
    // timing glitch) aborted the ENTIRE run - skipping the secondary time and
    // the whole fallback window even when a real, bookable slot was still
    // sitting there unclaimed. That is the most likely cause of recent
    // failures and is now fixed: a failure on one slot just moves on.
    // Keep trying until booked or RETRY_UNTIL (default 19:05 London) passes.
    // Previously the run tried each time once after 19:00 and gave up, so a
    // single unlucky moment (sheet mid-update, slow page) lost the booking even
    // though the slot was still free (Thu 3 Dec: failed 19:00:39, slot still
    // free the next day). Only manual runs without the 19:00 wait try once.
    const retryUntil = parseClock(env("RETRY_UNTIL", "19:05")).minutes;
    const manualRetryPasses = Number(env("MANUAL_RETRY_PASSES", "3"));
    let pass = 0;
    while (true) {
      pass += 1;
      if (submittedSlot) {
        throw new Error(
          `Slot ${submittedSlot} was reserved but the booking did not complete (partner entry or confirmation failed). ` +
            "Check the tee sheet now: slots with Anonymous partners are auto-removed after 15 minutes."
        );
      }
      if (pass > 1) {
        console.log(`[${ts()}] Nothing booked yet - pass ${pass}, reloading grid and trying again.`);
        // Shortened from 1000ms: this fires inside the 19:00-19:05 contested
        // window, with no pending navigation to settle (the prior attempt
        // already finished or failed outright) - 150ms is enough breathing
        // room without burning most of a second every retry pass.
        await sleep(150);
        // "commit" instead of "domcontentloaded" - same reasoning as the
        // initial post-release reload: this reload also happens squarely in
        // the window other members are racing for the same slot.
        await page.goto(gridUrl, { waitUntil: "commit", timeout: 30000 }).catch(() => {});
        await dismissCookieBanner(page);
        if (await acceptCodeOfConductIfPresent(page)) {
          await page.goto(gridUrl, { waitUntil: "commit", timeout: 30000 }).catch(() => {});
          await dismissCookieBanner(page);
        }
        pageIsOnGrid = true;
      }
      for (const time of candidateTimes) {
        try {
          const result = await attemptTimeWithRetry(page, gridUrl, time, { freshGrid: !pageIsOnGrid });
          if (result === "booked" || result === "dry-run") {
            return;
          }
          pageIsOnGrid = result === "unavailable";
        } catch (error) {
          console.log(
            `[${ts()}] Attempt for ${time} failed (${error.message}); moving on to the next candidate time instead of aborting the whole run.`
          );
          await saveFailureArtifacts(page, error).catch(() => {});
          pageIsOnGrid = false;
        }
      }

      // Preferred times can vanish before we even reach the grid if the job's
      // scheduled start was delayed (GitHub's cron trigger is not guaranteed to
      // fire on time - see workflow comment). Rather than give up outright, scan
      // the live grid for any other open slot inside a wider acceptable window
      // and try the nearest one to the primary time first.
      if (config.fallbackWindowStart && config.fallbackWindowEnd) {
        console.log(
          `Preferred times unavailable; scanning for any open slot between ${config.fallbackWindowStart} and ${config.fallbackWindowEnd}.`
        );
        await page.goto(gridUrl, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
        await dismissCookieBanner(page);
        pageIsOnGrid = true;

        const fallbackTimes = (
          await discoverAvailableTimes(page, config.fallbackWindowStart, config.fallbackWindowEnd)
        ).filter((time) => !candidateTimes.includes(time));

        if (fallbackTimes.length === 0) {
          console.log("No fallback slots found in range either.");
        } else {
          console.log(`Fallback candidates, nearest to primary time first: ${fallbackTimes.join(", ")}`);
          for (const time of fallbackTimes) {
            try {
              const result = await attemptTimeWithRetry(page, gridUrl, time, { freshGrid: !pageIsOnGrid });
              if (result === "booked" || result === "dry-run") {
                return;
              }
              pageIsOnGrid = result === "unavailable";
            } catch (error) {
              console.log(
                `[${ts()}] Attempt for fallback slot ${time} failed (${error.message}); moving on to the next fallback slot.`
              );
              await saveFailureArtifacts(page, error).catch(() => {});
              pageIsOnGrid = false;
            }
          }
        }
      }


      if (config.waitFor1900) {
        const nowParts = londonNow();
        if (nowParts.hour * 60 + nowParts.minute >= retryUntil) break;
      } else if (pass >= manualRetryPasses) {
        // Manual/custom dispatches (WAIT_FOR_1900=false) used to break after
        // exactly one pass, with no protection against the grid not having
        // finished rendering its Book links yet right after the Code of
        // Conduct consent navigation - confirmed from a real run that read 0
        // links across an entire fallback window seconds after a different
        // run found 30+ in the same window. A few bounded extra passes absorb
        // that transient race without turning a manual dispatch into a
        // long-running job.
        break;
      }
    }

    throw new Error(
      `No bookable tee time found. Preferred: ${candidateTimes.join(", ")}.` +
        (config.fallbackWindowStart && config.fallbackWindowEnd
          ? ` Fallback window ${config.fallbackWindowStart}-${config.fallbackWindowEnd} also had nothing available.`
          : "")
    );
  } catch (error) {
    await saveFailureArtifacts(page, error);
    throw error;
  } finally {
    await browser.close();
  }
}

async function loginAsMember(page) {
  await page.goto(config.loginUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  await dismissCookieBanner(page);

  const memberField = page.locator("#memberid");
  const pinField = page.locator("#pin");

  if (!(await waitVisible(memberField, 10000))) {
    console.log("Member login form was not visible; continuing in case an existing session is active.");
    return;
  }

  await memberField.fill(config.memberId);
  await pinField.fill(config.pin);

  const keepLoggedIn = page.locator('input[name="cachemid"]');
  if (await waitVisible(keepLoggedIn, 1000)) {
    await keepLoggedIn.check().catch(() => {});
  }

  await Promise.all([
    page.waitForLoadState("domcontentloaded").catch(() => {}),
    page.locator('input[type="submit"][value="Login"], button:has-text("Login")').first().click(),
  ]);

  const body = await bodyText(page);
  if (/invalid|incorrect|try again|login required/i.test(body) && (await waitVisible(memberField, 1000))) {
    throw new Error("Member login did not succeed. Check IG_MEMBER_ID and IG_PIN secrets.");
  }
  if (await isRegistrationPage(page, body)) {
    throw new Error("Member login did not reach the booking area; the site showed a registration page. Check IG_MEMBER_ID and IG_PIN secrets.");
  }
}

async function attemptTime(page, gridUrl, time, { freshGrid = true } = {}) {
  if (submittedSlot) {
    throw new Error(`${submittedSlot} was already submitted in this run; not booking a second slot.`);
  }
  console.log(`[${ts()}] Trying ${time} on the live grid.`);

  if (freshGrid) {
    // Only re-navigate when the page isn't already known to be on the grid -
    // every extra navigation costs real time in the seconds right after
    // release, exactly when other members' sessions are racing for the slot.
    // "commit" instead of "domcontentloaded": waitVisible() calls below and
    // in the caller already do their own element-level wait.
    await page.goto(gridUrl, { waitUntil: "commit", timeout: 30000 });
    await dismissCookieBanner(page);

    if (await acceptCodeOfConductIfPresent(page)) {
      await page.goto(gridUrl, { waitUntil: "commit", timeout: 30000 }).catch(() => {});
      await dismissCookieBanner(page);
    }
  }

  await guardAgainstUnexpectedScreens(page, time);

  // The site renders one "Book" link per open slot, each with its own href like
  // "?date=...&book=17:40:00" (confirmed from real site diagnostics). Scoping to
  // this exact href means we can never click a different time's button, even
  // though many other "Book" links for other times are on the same page.
  const bookLink = page.locator(`a.inlineBooking[href*="book=${time}:00"]`).first();
  const isBookable = await waitVisible(bookLink, 2000);

  if (!isBookable) {
    const stillTaken = await hasText(
      page,
      /not available|no longer available|already booked|fully booked|booking is not open|not yet open/i
    );
    console.log(
      stillTaken
        ? `${time} is not available - the slot text indicates it's taken or not open yet.`
        : `${time} has no visible "Book" link on the grid - most likely already taken.`
    );
    return "unavailable";
  }

  // Millisecond stage timing for the click-to-submit gap: this is the window
  // other members' sessions are racing us for the same slot in, so every
  // stage is measured on every real attempt (not just during investigation)
  // to keep this diagnosable from the ordinary run log.
  const gapStart = Date.now();
  console.log(`[${ts()}] Clicking Book for ${time}.`);
  await bookLink.click();
  const tBookClicked = Date.now();

  // The site expands that row inline (rather than navigating to a new page), so
  // wait for the matching submit button to render before doing anything else.
  const submitButton = await findBookingSubmitButton(page, time, 20000);
  const tButtonFound = Date.now();
  console.log(`[stage] Book click->submit button found: ${tButtonFound - tBookClicked}ms.`);
  if (!submitButton) {
    await savePageDiagnostics(page, `no-inline-form-${time.replace(":", "")}`).catch(() => {});
    await saveScreenshot(page, `no-inline-form-${time.replace(":", "")}.png`).catch(() => {});
    throw new Error(`Clicked Book for ${time}, but its inline booking form/submit button never appeared. See diagnostics.`);
  }

  await fillBookingForm(page);
  const tPlayersSet = Date.now();
  console.log(`[stage] Submit button found->player count selected: ${tPlayersSet - tButtonFound}ms.`);

  const afterFillText = await confirmationCheckText(page);
  const tSafetyChecked = Date.now();
  console.log(`[stage] Player count selected->pre-submit safety check done: ${tSafetyChecked - tPlayersSet}ms.`);
  if (isConfirmationText(afterFillText)) {
    console.log(`Booking appears confirmed for ${time} on ${config.targetDate || defaultTargetDateIso()}.`);
    await saveScreenshot(page, `submitted-${time.replace(":", "")}.png`);
    return "booked";
  }
  if (/payment|card number|checkout|pay now/i.test(afterFillText)) {
    throw new Error("A payment screen appeared, but this member booking should require no payment. Stopping.");
  }

  if (config.dryRun) {
    await saveScreenshot(page, `ready-${time.replace(":", "")}.png`);
    console.log(`Dry run reached the booking screen for ${time}. No final submit clicked.`);
    console.log(`[stage] Total click-to-submit-ready gap: ${tSafetyChecked - gapStart}ms (dry run stops here).`);
    return "dry-run";
  }

  console.log(`[${ts()}] Clicking the scoped submit button: Book teetime at ${time}.`);
  console.log(`[stage] Total Book-click->submit-click gap: ${Date.now() - gapStart}ms.`);
  await submitButton.click();
  // From here a slot may be reserved in Verrol's name. Never book another one
  // in this run, even if partner entry below fails.
  submittedSlot = time;
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await saveScreenshot(page, `submitted-${time.replace(":", "")}.png`);

  const finalText = await pollUntilText(
    () => confirmationCheckText(page),
    (text) =>
      isConfirmationText(text) ||
      isProvisionalBookingText(text) ||
      TAKEN_WHILE_VIEWING.test(text) ||
      /payment|card number|checkout|pay now/i.test(text)
  );
  if (TAKEN_WHILE_VIEWING.test(finalText)) {
    // Site rejected the submit: nothing was reserved, so it is safe to try
    // the next time (4 Dec live run: this text was treated as "unclear",
    // costing ~10s and blocking the backup time).
    console.log(`[${ts()}] ${time} was taken by someone else just before our submit; moving on.`);
    submittedSlot = "";
    // "commit": this is the exact reload that cost real time right after the
    // 6 Dec 2026 "taken by someone else" result, moving on to the next
    // candidate time - still squarely in the contested window.
    await page.goto(gridUrl, { waitUntil: "commit", timeout: 30000 }).catch(() => {});
    await dismissCookieBanner(page);
    return "unavailable";
  }
  if (isProvisionalBookingText(finalText)) {
    console.log(`Provisional booking held for ${time}; entering playing partner details.`);
    await completePartnerDetails(page, time, config.players);
    const readyText = await confirmationCheckText(page);
    const finishClicked = await finishPartnerDetailsIfPresent(page, readyText, config.players);
    await saveScreenshot(page, `partners-complete-${time.replace(":", "")}.png`);

    const completedText = await confirmationCheckText(page);
    if (finishClicked || isPartnerDetailsComplete(completedText, config.players)) {
      console.log(`Booking details appear complete for ${time} on ${config.targetDate || defaultTargetDateIso()}.`);
      return "booked";
    }

    await savePageDiagnostics(page, `partners-incomplete-${time.replace(":", "")}`).catch(() => {});
    throw new Error(`Entered partner details for ${time}, but the page still did not look complete. See diagnostics.`);
  }

  if (isConfirmationText(finalText)) {
    console.log(`Booking appears confirmed for ${time} on ${config.targetDate || defaultTargetDateIso()}.`);
    return "booked";
  }

  if (/payment|card number|checkout|pay now/i.test(finalText)) {
    throw new Error("A payment screen appeared, but this member booking should require no payment. Stopping.");
  }

  // Log a raw text sample directly to the run log (not just to the artifact
  // diagnostics file), since the diagnostics ZIP is not always reachable from
  // every environment that reads these logs. A known, previously-seen notice
  // ("you already have a teetime booked for this day") is checked explicitly
  // since confirmationCheckText() strips it as noise before pattern-matching,
  // so it would otherwise vanish without a trace here.
  const rawText = await bodyText(page);
  const hasExistingBookingNotice = /you\s+already\s+have\s+a\s+teetime\s+booked\s+for\s+this\s+day/i.test(rawText);
  console.log(
    `Unclear result for ${time}. Existing-booking notice present: ${hasExistingBookingNotice}. ` +
      `Raw page text (first 600 chars): ${rawText.slice(0, 600).replace(/\s+/g, " ").trim()}`
  );
  await savePageDiagnostics(page, `unclear-result-${time.replace(":", "")}`).catch(() => {});
  return "unclear";
}

// Submission can land in an unrecognized page state on a transient glitch
// (and the site's own grid prevents a duplicate booking of an already-booked
// slot, so retrying is safe either way: if the first attempt actually
// succeeded, the retry will see the slot as unavailable and move on). Give
// an "unclear" result one retry before treating the slot as failed.
async function attemptTimeWithRetry(page, gridUrl, time, { freshGrid = true } = {}) {
  const result = await attemptTime(page, gridUrl, time, { freshGrid });
  if (result !== "unclear") return result;

  console.log(`[${ts()}] Result for ${time} was unclear; retrying once before giving up on this slot.`);
  // Page state after an "unclear" result is unknown (we may be sat on a
  // results/error page rather than the grid), so the retry always forces a
  // fresh navigation regardless of what the caller passed in.
  return attemptTime(page, gridUrl, time, { freshGrid: true });
}

// Looks at every inline "Book" link currently rendered on the grid and returns
// the open tee times within [minTime, maxTime], ordered by closeness to the
// configured primary time. Used as a last-resort fallback when both preferred
// times are already gone by the time we reach the grid.
async function discoverAvailableTimes(page, minTime, maxTime) {
  const hrefs = await page
    .locator('a.inlineBooking[href*="book="]')
    .evaluateAll((links) => links.map((el) => el.getAttribute("href") || ""));

  const times = new Set();
  for (const href of hrefs) {
    const match = href.match(/book=(\d{2}:\d{2}):00/);
    if (match) times.add(match[1]);
  }

  const minMinutes = parseClock(minTime).minutes;
  const maxMinutes = parseClock(maxTime).minutes;
  const anchorMinutes = parseClock(config.primaryTime || minTime).minutes;

  return [...times]
    .filter((time) => {
      const minutes = parseClock(time).minutes;
      return minutes >= minMinutes && minutes <= maxMinutes;
    })
    .sort((a, b) => Math.abs(parseClock(a).minutes - anchorMinutes) - Math.abs(parseClock(b).minutes - anchorMinutes));
}

async function findBookingSubmitButton(page, time, timeoutMs) {
  // KNOWN DISPROVEN ATTEMPT (13 Dec 2026): a .filter({ hasText }) fast path
  // was tried here on the theory that scanning every candidate's text and
  // attributes one Node<->browser round trip at a time was the dominant
  // cost of the gap between clicking "Book" and the player-count radio
  // being selectable. A direct, same-conditions A/B dispatch disproved it:
  // the original manual scan below found the button in 1.4s; the filter
  // version took 3.9s on a comparable slot. Reverted - do not re-add a
  // filter-based fast path without a controlled live comparison proving it
  // first, exactly like this one.
  //
  // NARROWED CANDIDATE SELECTOR (27 Dec 2026, live A/B proven - see PR):
  // every "Book" link on the grid (dozens before release, confirmed from
  // real diagnostics dumps) also carries class "btn" (className is "button
  // inlineBooking btn btn-success"), so the old selector's `a.btn, a.button`
  // terms matched every single one of them as a candidate, each needing its
  // own controlText() (4 sequential awaits) before reaching the real submit
  // button. The real submit button is always a <button type="submit">
  // (confirmed from every diagnostics capture this session), never an <a>,
  // so excluding the Book links' own class (:not(.inlineBooking)) from the
  // anchor terms removes that entire candidate set via a plain CSS selector
  // - a different mechanism to the disproven Playwright-side .filter() above,
  // not a retry of it. Live-timed before and after this change (same date,
  // comparable grid state) to confirm it is actually faster, not just in
  // theory - do not widen this selector back without the same proof.
  const deadline = Date.now() + timeoutMs;
  const label = new RegExp(`book\\s+tee\\s*time\\s+at\\s+${escapeRegex(time)}`, "i");

  while (Date.now() < deadline) {
    const candidates = await page
      .locator("button, input[type='submit'], input[type='button'], a.btn:not(.inlineBooking), a.button:not(.inlineBooking)")
      .all();
    for (const candidate of candidates) {
      if (!label.test(await controlText(candidate))) continue;
      if (await waitVisible(candidate, 500)) return candidate;
    }
    // KNOWN DISPROVEN ATTEMPT (27 Dec 2026): shortening this to 50ms was
    // tried on the theory that, with the candidate scan now cheap (narrowed
    // selector, above), polling more often would only cost a few extra cheap
    // scans while catching the rendered button sooner. A live A/B dispatch
    // disproved it: 250ms averaged ~1022ms to find the button across 3
    // samples; 50ms averaged ~1129ms across 3 samples - each extra
    // page.locator(...).all() round trip costs more than the shorter idle
    // wait saves. Left at 250ms - do not shorten this again without the same
    // kind of live, same-conditions comparison.
    await sleep(250);
  }

  return null;
}

// Some generic site notices (e.g. an unrelated sidebar reminder) contain words
// like "booked" and would otherwise cause a false-positive confirmation match.
// Strip known noise phrases before testing for a real confirmation.
function confirmationCheckText(page) {
  return bodyText(page).then((text) =>
    text.replace(/you\s+already\s+have\s+a\s+teetime\s+booked\s+for\s+this\s+day[^\n]*/gi, "")
  );
}

async function guardAgainstUnexpectedScreens(page, time) {
  const body = await bodyText(page);

  // isVisible() checks instantly. These used waitVisible(…, 1000), which waited
  // the full second each when the fields were (normally) absent: 2s lost per
  // attempt in the race window (4 Dec test: slot taken by someone else while
  // we were still 4.5s from submitting).
  if (await page.locator("#memberid, #pin").first().isVisible().catch(() => false)) {
    throw new Error("The site returned to the member login page. The session may not have been retained.");
  }

  if (await page.locator("#teeemail, #teepassword").first().isVisible().catch(() => false)) {
    throw new Error("The site showed the visitor tee-time login instead of the member booking flow.");
  }

  if (await isRegistrationPage(page, body)) {
    throw new Error(`The site showed a registration page instead of the member booking form for ${time}. The login/session may not be valid.`);
  }

  if (/captcha|security check|verify you are human/i.test(body)) {
    throw new Error("A CAPTCHA or security check appeared. Stopping rather than bypassing it.");
  }

  if (/payment|card number|checkout|pay now/i.test(body)) {
    throw new Error("A payment flow appeared. Stopping because the member booking should not require payment.");
  }

  if (!new RegExp(time.replace(":", "\\s*:?\\s*")).test(body) && !/book|confirm|reserve|player|member/i.test(body)) {
    console.log("Could not clearly verify booking page text, but continuing to look for a booking form.");
  }
}

async function fillBookingForm(page) {
  await setPlayerCount(page, config.players.length);
  // The initial "Book" popup has no name-entry fields (confirmed again on the
  // 4 Dec live run: "Only found 0 partner/player fields"); partner names are
  // added on the Edit Booking page after the slot is reserved. Scanning for
  // fields here only cost time in the race window, so it is skipped.
}

async function setPlayerCount(page, count) {
  // Confirmed from real diagnostics: the site uses radio inputs named "numslots"
  // with values 1-4, NOT a link or <select>. Multiple copies of this radio group
  // exist in the DOM (one per bookable slot on the grid), so we must scope to the
  // one that's actually visible - i.e. the popup tied to the slot we just clicked.
  const radio = page.locator(`input[name="numslots"][value="${count}"]:visible`).first();
  const isPresent = await waitVisible(radio, 3000);
  if (!isPresent) {
    // This used to just log and continue, which let fillBookingForm carry on
    // to submit with whatever player count the form defaulted to. That is
    // exactly what caused a real incomplete single-player booking: the radio
    // check silently failed, the form still submitted, and the site took the
    // booking anyway with the wrong headcount. Abort this slot instead - the
    // caller's per-slot try/catch moves on to the next candidate/fallback
    // time, which is always safer than submitting a booking for the wrong
    // number of players.
    throw new Error(`Could not find a visible numslots radio for ${count} players; refusing to submit with the wrong player count.`);
  }
  console.log(`Selecting ${count} players via numslots radio.`);
  // KNOWN OPEN ISSUE (8 Dec 2026): this hung for the full 30s default action
  // timeout on a real run ("<label class='btn '>...</label> intercepts
  // pointer events"), losing the 08:40 slot to the stall, not to real
  // contention. A same-session fix (click the enclosing label instead of
  // the raw input) was tried and DISPROVEN by a live re-test - it hit the
  // identical hang. The real cause is still unconfirmed: the grid appears to
  // render every open slot's own numslots radios at once (not just the
  // clicked one), which :visible alone may not disambiguate for value=1
  // (nearly every open slot qualifies) even though it reliably has for
  // value=4 (only a fully empty slot does) - but this has not been proven
  // with DOM evidence. Do not re-attempt a fix without first capturing the
  // overlapping element's real identity/position at the moment of failure.
  // Low near-term priority: every real booking is a four-ball until 31
  // March 2027 per the current PLAYER_NAMES override, so count=1 is not
  // exercised in production until then.
  await radio.check();
  if (!(await radio.isChecked().catch(() => false))) {
    throw new Error(`Clicked the numslots radio for ${count} players, but it did not end up checked; refusing to submit with the wrong player count.`);
  }
}

async function fillPlayerNames(page, players) {
  const visibleInputs = await page
    .locator('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea')
    .all();

  const candidateInputs = [];
  for (const input of visibleInputs) {
    const descriptor = [
      await input.getAttribute("name").catch(() => ""),
      await input.getAttribute("id").catch(() => ""),
      await input.getAttribute("placeholder").catch(() => ""),
      await input.getAttribute("aria-label").catch(() => ""),
    ]
      .join(" ")
      .toLowerCase();

    if (/csrf|password|pin|email|phone|mobile|terms|note|comment/.test(descriptor)) continue;
    if (/player|member|guest|name|partner|slot/.test(descriptor) && (await waitVisible(input, 300))) {
      candidateInputs.push(input);
    }
  }

  const namesToFill = players.slice(1);
  for (let i = 0; i < Math.min(namesToFill.length, candidateInputs.length); i += 1) {
    await candidateInputs[i].fill(namesToFill[i]).catch(async () => {
      await candidateInputs[i].click();
      await candidateInputs[i].pressSequentially(namesToFill[i], { delay: 15 });
    });
    await page.keyboard.press("Tab").catch(() => {});
  }

  if (namesToFill.length > candidateInputs.length) {
    console.log(
      `Only found ${candidateInputs.length} partner/player fields for ${namesToFill.length} additional players. The booking page may use a custom member picker.`
    );
  }
}

async function completePartnerDetails(page, time, players) {
  const partnerNames = players.slice(1);
  if (partnerNames.length === 0) return;

  await savePageDiagnostics(page, `provisional-${time.replace(":", "")}`).catch(() => {});

  for (let index = 0; index < partnerNames.length; index += 1) {
    const playerNumber = index + 2;
    const partnerName = partnerNames[index];
    let currentText = await bodyText(page);

    if (playerNameLooksPresent(currentText, partnerName)) {
      console.log(`Player ${playerNumber} already appears to be ${partnerName}.`);
      continue;
    }

    if (!isProvisionalBookingText(currentText)) {
      await savePageDiagnostics(page, `before-player-${playerNumber}-unexpected-page`).catch(() => {});
      throw new Error(`Expected the provisional booking page before entering Player ${playerNumber}, but found a different page.`);
    }

    const detailsLink = await findEnterDetailsLink(page, playerNumber);
    if (!detailsLink) {
      await savePageDiagnostics(page, `missing-player-${playerNumber}-details-link`).catch(() => {});
      throw new Error(`Could not find the Enter Details link for Player ${playerNumber}.`);
    }

    console.log(`Opening Enter Details for Player ${playerNumber}: ${partnerName}.`);
    await Promise.all([
      page.waitForLoadState("domcontentloaded").catch(() => {}),
      detailsLink.click(),
    ]);
    await dismissCookieBanner(page);
    await savePageDiagnostics(page, `player-${playerNumber}-details-opened`).catch(() => {});

    await fillPartnerDetailPage(page, partnerName, playerNumber);
    await returnToProvisionalBookingIfNeeded(page);

    currentText = await pollUntilText(
      () => bodyText(page),
      (text) => playerNameLooksPresent(text, partnerName)
    );
    if (!playerNameLooksPresent(currentText, partnerName)) {
      await savePageDiagnostics(page, `player-${playerNumber}-not-saved`).catch(() => {});
      throw new Error(`Entered Player ${playerNumber} as ${partnerName}, but the booking page did not show that name afterward.`);
    }

    await saveScreenshot(page, `player-${playerNumber}-${safeLabel(partnerName)}.png`).catch(() => {});
  }
}

async function findEnterDetailsLink(page, playerNumber) {
  const rowLink = page
    .locator(`xpath=//*[normalize-space(.)="Player ${playerNumber}"]/following::a[contains(normalize-space(.), "Enter Details")][1]`)
    .first();
  if (await waitVisible(rowLink, 1000)) return rowLink;

  const links = await page.getByRole("link", { name: /enter details/i }).all();
  for (const link of links) {
    if (await waitVisible(link, 500)) return link;
  }

  return null;
}

async function fillPartnerDetailPage(page, partnerName, playerNumber) {
  await openAnotherMemberPicker(page);

  const searchTerm = partnerSearchTerm(partnerName);

  // Retrying the search itself is safe even though the tee time and this
  // player's slot are already held: nothing here is a booking-affecting
  // action, just typing into the search box and reading back the results.
  // So a transient glitch on the first attempt (slow live-filter render, a
  // stale result list) can be retried with no risk of a duplicate booking.
  let matched = false;
  for (let attempt = 1; attempt <= 2 && !matched; attempt += 1) {
    if (attempt > 1) {
      console.log(`Retrying partner search for Player ${playerNumber} (attempt ${attempt}).`);
    }

    // Re-find the input fresh on every attempt, rather than once before the
    // loop. selectPartnerSuggestion's search-button fallback (below) can
    // trigger a real page navigation when the live filter finds nothing; a
    // locator captured before that navigation can resolve to a different -
    // or missing - element afterward, which would make this "retry" silently
    // act on the wrong control instead of actually retrying the search.
    const input = await findPartnerInput(page);
    if (!input) {
      if (attempt === 1) {
        await savePageDiagnostics(page, `player-${playerNumber}-no-input`).catch(() => {});
        throw new Error(`Could not find a visible name/member search input for Player ${playerNumber}.`);
      }
      console.log(`Partner search input not found on retry for Player ${playerNumber}; giving up on this attempt.`);
      break;
    }

    console.log(`Searching partner surname prefix for Player ${playerNumber}: ${searchTerm}.`);
    // The site's partner search box (class "keypartner") filters its member
    // list live as real keystrokes are typed. Playwright's fill() sets the
    // value directly without dispatching per-character key events, so the
    // site's filter never ran and the default/frequent-partner list stayed
    // on screen (confirmed from a real failed run's diagnostics). Type the
    // term character-by-character so the live filter actually fires.
    await input.click();
    await input.fill("").catch(() => {});
    await input.pressSequentially(searchTerm, { delay: 80 });
    await sleep(600);

    matched = await selectPartnerSuggestion(page, partnerName);
  }

  if (!matched) {
    // Log directly to the run log, not just to the artifact diagnostics file,
    // since the diagnostics ZIP is not always reachable from every
    // environment that reads these logs. Lists every candidate the search
    // actually returned (or confirms the list was empty) so a real site
    // change can be told apart from a matching-logic bug without a download.
    const candidateTexts = await page.locator('a[href*="addpartner="]').allTextContents().catch(() => []);
    const rawText = await bodyText(page);
    console.log(
      `No match for Player ${playerNumber} (${partnerName}) using search term "${partnerSearchTerm(partnerName)}". ` +
        `Candidate results (${candidateTexts.length}): ${JSON.stringify(candidateTexts.slice(0, 30))}. ` +
        `Raw page text (first 600 chars): ${rawText.slice(0, 600).replace(/\s+/g, " ").trim()}`
    );
    await savePageDiagnostics(page, `player-${playerNumber}-partner-not-found`).catch(() => {});
    throw new Error(`Could not select a matching member record for Player ${playerNumber}: ${partnerName}.`);
  }

  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await sleep(500);
}

async function findPartnerInput(page) {
  const candidates = await page
    .locator('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea')
    .all();

  let fallback = null;
  for (const candidate of candidates) {
    const descriptor = [
      await candidate.getAttribute("name").catch(() => ""),
      await candidate.getAttribute("id").catch(() => ""),
      await candidate.getAttribute("placeholder").catch(() => ""),
      await candidate.getAttribute("aria-label").catch(() => ""),
      await candidate.getAttribute("title").catch(() => ""),
    ]
      .join(" ")
      .toLowerCase();

    if (/csrf|password|pin|email|phone|mobile|terms|note|comment|date|time/.test(descriptor)) continue;
    if (/member|player|guest|name|partner|search/.test(descriptor)) {
      if (await waitVisible(candidate, 500)) return candidate;
      continue;
    }
    fallback ??= candidate;
  }

  if (fallback && (await waitVisible(fallback, 500))) return fallback;
  return null;
}

async function openAnotherMemberPicker(page) {
  const anotherMember = page.getByRole("link", { name: /another member/i }).first();
  if (!(await waitVisible(anotherMember, 1000))) return;

  await Promise.all([
    page.waitForLoadState("domcontentloaded").catch(() => {}),
    anotherMember.click(),
  ]);
  await dismissCookieBanner(page);
  await sleep(500);
}

async function selectPartnerSuggestion(page, partnerName) {
  await sleep(750);

  const exactSuggestion = await findPartnerResult(page, partnerName, "exact");
  if (exactSuggestion) {
    await exactSuggestion.click();
    return true;
  }

  // The live filter (typed character-by-character above) already narrows the
  // list as it goes; check it leniently before reaching for a generic
  // "search/find/submit" control below. That control is matched by text/href
  // anywhere on the page, not scoped to the partner picker, so prefer a
  // lenient match against results we already know are live-filtered over
  // risking a click on an unrelated page control.
  const liveFilteredMatch = await findPartnerResult(page, partnerName, "matching-name");
  if (liveFilteredMatch) {
    console.log(`Selecting live-filtered member result for ${partnerName}.`);
    await liveFilteredMatch.click();
    return true;
  }

  const searchButton = await findActionButton(page, [/search/i, /find/i, /lookup/i, /^submit$/i], /cancel|back|delete|remove/i);
  if (searchButton) {
    console.log(`Submitting member surname search for ${partnerName}.`);
    await searchButton.click().catch(() => {});
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await sleep(750);

    const searchedMatch = await findPartnerResult(page, partnerName, "matching-name");
    if (searchedMatch) {
      console.log(`Selecting visible member result for ${partnerName}.`);
      await searchedMatch.click();
      return true;
    }

    await selectFirstInitialRange(page, partnerName);

    const rangedMatch = await findPartnerResult(page, partnerName, "matching-name");
    if (rangedMatch) {
      console.log(`Selecting ranged member result for ${partnerName}.`);
      await rangedMatch.click();
      return true;
    }
  }

  return false;
}

async function selectFirstInitialRange(page, partnerName) {
  const label = firstInitialRangeLabel(partnerName);
  if (!label) return;

  const rangeLink = page.getByRole("link", { name: label }).first();
  if (!(await waitVisible(rangeLink, 1000))) return;

  console.log(`Filtering member results to first-name range ${label}.`);
  await rangeLink.click().catch(() => {});
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await sleep(1500);
}

// The actual matching rules live in lib/matching.mjs (classifyPartnerCandidate)
// where they're unit tested directly - this function just iterates the live
// DOM candidates and applies that pure classifier to each one's text.
async function findPartnerResult(page, partnerName, mode) {
  const links = await page.locator('a[href*="addpartner="]').all();
  const initialMatches = [];
  let primaryMatch = null;

  // Match on text content only here - do NOT gate candidates on isVisible()
  // while scanning. isVisible() reports the instantaneous state with no
  // waiting, unlike click(), which auto-waits for an element to become
  // actionable. A real failed run confirmed this: the correct member was
  // present in the result text (verified from that run's own diagnostics),
  // but every candidate read as not yet visible at the exact instant this
  // function ran, right after the result list had just been rendered.
  for (const link of links) {
    const text = await controlText(link);
    const { isMatch, isInitialCandidate } = classifyPartnerCandidate(text, partnerName, mode);
    if (isMatch) {
      primaryMatch = link;
      break;
    }
    if (isInitialCandidate) initialMatches.push(link);
  }

  // If several members share a surname, only trust the initial-based match when
  // it's unambiguous; otherwise fall through and let the caller retry another way.
  const candidate = primaryMatch || (initialMatches.length === 1 ? initialMatches[0] : null);
  if (!candidate) return null;

  // Now actually wait for that specific candidate to become actionable,
  // instead of trusting the earlier non-waiting snapshot. Resolves
  // immediately if it's already visible, so this costs nothing in the
  // common case.
  return (await waitVisible(candidate, 3000)) ? candidate : null;
}

async function returnToProvisionalBookingIfNeeded(page) {
  const text = await bodyText(page);
  if (isProvisionalBookingText(text)) return;

  const backLink = await findActionButton(page, [/back to booking/i, /return to booking/i, /done/i, /continue/i], /cancel|remove|delete|logout|login/i);
  if (!backLink) return;

  await Promise.all([
    page.waitForLoadState("domcontentloaded").catch(() => {}),
    backLink.click(),
  ]);
  await dismissCookieBanner(page);
}

async function finishPartnerDetailsIfPresent(page, text, players) {
  // allPartnerNamesPresent alone is vacuously true for a single-ball
  // (no-partner) booking, so the member's own name must be checked too -
  // otherwise this would click Finish on a page that never actually shows
  // Verrol's booking at all.
  if (!allPartnerNamesPresent(text, players) || !playerNameLooksPresent(text, players[0])) return false;

  const finishLink = page.locator("a.finish, a[href*='redirectToHome=1']").filter({ hasText: /finish/i }).first();
  if (!(await waitVisible(finishLink, 1000))) {
    console.log("All partner names are present, but no Finish link was visible.");
    return false;
  }

  console.log("Clicking Finish to send partner emails.");
  await Promise.all([
    page.waitForLoadState("domcontentloaded").catch(() => {}),
    finishLink.click(),
  ]);
  await dismissCookieBanner(page);
  await sleep(500);
  return true;
}

async function findActionButton(page, labels, blockers) {
  const candidates = await page.locator("button, input[type='submit'], input[type='button'], a.btn, a.button, a").all();
  for (const candidate of candidates) {
    const text = await controlText(candidate);
    const href = `${await candidate.getAttribute("href").catch(() => "")}`;
    if (!text && !href) continue;
    if (blockers.test(text) || blockers.test(href)) continue;
    if (labels.some((label) => label.test(text) || label.test(href)) && (await waitVisible(candidate, 500))) {
      return candidate;
    }
  }
  return null;
}

async function controlText(locator) {
  return [
    await locator.innerText().catch(() => ""),
    await locator.getAttribute("value").catch(() => ""),
    await locator.getAttribute("aria-label").catch(() => ""),
    await locator.getAttribute("title").catch(() => ""),
  ]
    .filter(Boolean)
    .join(" ")
    .trim();
}

function safeLabel(value) {
  return normalizeHumanText(value).replace(/\s+/g, "-") || "player";
}

async function acceptCodeOfConductIfPresent(page) {
  // The site gates booking behind a one-time consent page (ttbconsent.php) for a
  // fresh session, with an exact link: text "I accept this code of conduct",
  // href "?action=accept", class "btn btn-success". Confirmed from real diagnostics.
  const acceptLink = page.getByRole("link", { name: "I accept this code of conduct" });
  const isPresent = await waitVisible(acceptLink, 1000);
  if (!isPresent) return false;

  console.log("Tee Time Booking Code of Conduct gate detected; accepting it.");
  await Promise.all([
    page.waitForLoadState("domcontentloaded").catch(() => {}),
    acceptLink.click(),
  ]);
  return true;
}

async function dismissCookieBanner(page) {
  if (cookieBannerHandled) return;
  for (const name of [/accept/i, /agree/i, /close/i, /ok/i]) {
    const button = page.getByRole("button", { name }).first();
    if (await waitVisible(button, 300)) {
      await button.click().catch(() => {});
      cookieBannerHandled = true;
      return;
    }
  }
  // Also stop checking if it was simply never shown (cookie already set from
  // a prior visit) - no point re-checking every subsequent reload for a
  // banner that was never going to appear this run either.
  cookieBannerHandled = true;
}

// Reload the grid until the 19:00 release is actually visible: the primary or
// secondary time's Book link appears, or the number of Book links changes from
// the pre-release count. Gives up after RELEASE_POLL_SECONDS (default 180) and
// lets the normal attempt/fallback logic run anyway.
async function waitForRelease(page, gridUrl, linksBeforeRelease) {
  const maxMs = Number(env("RELEASE_POLL_SECONDS", "180")) * 1000;
  const start = Date.now();
  const allLinks = page.locator('a.inlineBooking[href*="book="]');
  const wanted = candidateTimes.map((time) => page.locator(`a.inlineBooking[href*="book=${time}:00"]`).first());
  let attempt = 0;

  while (Date.now() - start < maxMs) {
    attempt += 1;
    for (const link of wanted) {
      if (await waitVisible(link, attempt === 1 ? 1000 : 250)) {
        console.log(`[${ts()}] Release visible (preferred time bookable) after ${attempt} check(s).`);
        return true;
      }
    }
    const count = await allLinks.count().catch(() => 0);
    if (count > 0 && count !== linksBeforeRelease) {
      console.log(`[${ts()}] Release visible (${count} Book links, was ${linksBeforeRelease}) after ${attempt} check(s).`);
      return true;
    }
    console.log(`[${ts()}] Release not visible yet (check ${attempt}, ${count} Book links). Reloading grid.`);
    // Fast for the first 30s after 19:00 (slots usually open within seconds),
    // then ease off so the club's server isn't hammered for the full 3 minutes.
    await sleep(Date.now() - start < 30000 ? 200 : 1500);
    // Same "commit" reasoning as the initial post-release reload above.
    await page.goto(gridUrl, { waitUntil: "commit", timeout: 30000 }).catch(() => {});
    await dismissCookieBanner(page);
    if (await acceptCodeOfConductIfPresent(page)) {
      await page.goto(gridUrl, { waitUntil: "commit", timeout: 30000 }).catch(() => {});
      await dismissCookieBanner(page);
    }
  }

  console.log(`[${ts()}] Release still not visible after ${Math.round(maxMs / 1000)}s; trying slots anyway.`);
  return false;
}

async function waitUntilLocalClock(hhmm, label) {
  const target = parseClock(hhmm);
  const start = Date.now();
  // Widened from 40 minutes: the Sunday cron now fires hours before the login
  // target on purpose (see workflow comment) to absorb GitHub's scheduled-run
  // delays, so this wait genuinely needs to be able to sit for a long time.
  // 340 minutes keeps comfortable headroom under GitHub-hosted runners' hard
  // 360-minute job cap once setup/booking steps are accounted for.
  while (Date.now() - start < 340 * 60 * 1000) {
    const now = londonNow();
    const minutes = now.hour * 60 + now.minute;
    if (minutes >= target.minutes) {
      console.log(`[${ts()}] ${label} time reached in ${TIME_ZONE}: ${two(now.hour)}:${two(now.minute)}:${two(now.second)}.`);
      return;
    }
    // Poll coarsely while far from the target to avoid needless churn during a
    // long wait, but switch to fine-grained polling in the final second so we
    // cross the target with minimal overshoot - every extra millisecond here
    // is a millisecond other members' sessions get a head start.
    const secondsUntilTarget = target.minutes * 60 - (now.hour * 3600 + now.minute * 60 + now.second);
    await sleep(secondsUntilTarget <= 1 ? 20 : 250);
  }

  throw new Error(`Waited for ${hhmm} Europe/London, but it did not arrive inside the maximum wait window.`);
}

function validateConfig() {
  if (!config.memberId) throw new Error("Missing IG_MEMBER_ID secret.");
  if (!config.pin) throw new Error("Missing IG_PIN secret.");
  if (candidateTimes.length === 0) throw new Error("At least one tee time must be configured.");
  if (config.players.length === 0) throw new Error("At least one player must be configured.");
}

function buildBookingUrl(dateParam) {
  const url = new URL(config.bookingUrl);
  url.searchParams.set("date", dateParam);
  url.searchParams.set("course", config.courseId);
  url.searchParams.set("group", config.groupId);
  return url.toString();
}

function buildEditBookingUrl(editId) {
  // Confirmed from real diagnostics: memberbooking/?edit=<id>&newbooking=1
  // (the previous URL here) renders a page with only Player 1 and no
  // partner rows at all, so completePartnerDetails can never find an Enter
  // Details link for Player 2+ on it. member_teetime.php?edit=<id> is the
  // page that actually shows every player slot with its Enter Details link.
  const url = new URL(config.bookingUrl);
  url.pathname = "/member_teetime.php";
  url.search = "";
  url.searchParams.set("edit", editId);
  return url.toString();
}

function defaultTargetDateIso(parts = londonNow()) {
  if (config.targetDaysAhead !== null) {
    return addDaysIso(parts, config.targetDaysAhead);
  }

  const daysUntilSunday = (7 - parts.weekdayIndex) % 7;
  const daysToAdd = daysUntilSunday === 0 ? 7 : daysUntilSunday;
  return addDaysIso(parts, daysToAdd);
}

function addDaysIso(parts, days) {
  const noonUtc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 12, 0, 0));
  const future = londonParts(noonUtc);
  return `${future.year}-${two(future.month)}-${two(future.day)}`;
}

function londonNow() {
  return londonParts(new Date());
}

function londonParts(date) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const weekdayIndex = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  return {
    weekday: parts.weekday,
    weekdayIndex,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

async function hasText(page, pattern) {
  return pattern.test(await bodyText(page));
}

async function bodyText(page) {
  return page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
}

// Several site actions (submitting the booking form, selecting a partner
// suggestion) update the page inline via AJAX rather than a full navigation,
// so page.waitForLoadState("domcontentloaded") returns immediately without
// actually waiting for the update. A single text check right after can race
// the response and see stale content. Poll briefly for the expected state
// before giving up, instead of judging success/failure off one snapshot.
async function pollUntilText(fetchText, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let text = await fetchText();
  while (!predicate(text) && Date.now() < deadline) {
    await sleep(300);
    text = await fetchText();
  }
  return text;
}

async function isRegistrationPage(page, body = "") {
  const hasRegisterText = /\bregister\b/i.test(body) && /already have an account|log in|repeat password/i.test(body);
  const hasRegisterFields = await page
    .locator('input[name*="forename" i], input[name*="surname" i], input[name*="repeat" i], input[name*="password" i]')
    .count()
    .then((count) => count >= 2)
    .catch(() => false);
  return hasRegisterText || hasRegisterFields;
}

async function saveFailureArtifacts(page, error) {
  await saveScreenshot(page, "failure.png").catch(() => {});
  await savePageDiagnostics(page, "failure").catch(() => {});
  await fs.writeFile(path.join(ARTIFACT_DIR, "failure.txt"), `${error.stack || error.message}
`, "utf8").catch(() => {});
}

async function captureGridDiagnostics(page, label) {
  await saveScreenshot(page, `${label}.png`).catch(() => {});
  await savePageDiagnostics(page, label).catch(() => {});
}

async function savePageDiagnostics(page, label) {
  const diagnostics = await page.evaluate(() => ({
    url: window.location.href,
    title: document.title,
    bodyText: document.body?.innerText?.slice(0, 5000) || "",
    controls: Array.from(document.querySelectorAll("button, input, a"))
      .filter((element) => {
        const style = window.getComputedStyle(element);
        return style && style.display !== "none" && style.visibility !== "hidden";
      })
      .slice(0, 160)
      .map((element) => ({
        tag: element.tagName.toLowerCase(),
        type: element.getAttribute("type") || "",
        text: element.innerText || element.getAttribute("value") || element.getAttribute("aria-label") || element.getAttribute("title") || "",
        href: element.getAttribute("href") || "",
        name: element.getAttribute("name") || "",
        id: element.getAttribute("id") || "",
        value: element.getAttribute("value") || "",
        placeholder: element.getAttribute("placeholder") || "",
        ariaLabel: element.getAttribute("aria-label") || "",
        title: element.getAttribute("title") || "",
        className: element.getAttribute("class") || "",
        onclick: element.getAttribute("onclick") || "",
        dataset: { ...element.dataset },
      })),
  }));
  await fs.writeFile(path.join(ARTIFACT_DIR, `${label}-page.json`), JSON.stringify(diagnostics, null, 2), "utf8");
}

async function saveScreenshot(page, filename) {
  await page.screenshot({ path: path.join(ARTIFACT_DIR, filename), fullPage: true });
}

function flag(name, defaultValue = false) {
  const value = process.env[name];
  if (value === undefined || value === "") return defaultValue;
  return /^(1|true|yes|on)$/i.test(value);
}

function env(name, defaultValue = "") {
  return process.env[name] ?? defaultValue;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// locator.isVisible() reports the instantaneous DOM state with no waiting,
// unlike click(), which auto-waits for an element to become actionable.
// Right after a navigation or an inline AJAX update, a real element can
// legitimately read as "not visible yet" for a brief moment - confirmed from
// two separate real failures (a player-count radio, and a partner search
// result) where the correct element was demonstrably on the page but every
// isVisible() check against it returned false. Every place in this file that
// needs to know whether something IS or IS ABOUT TO BECOME visible should
// use this instead of a bare isVisible() check.
async function waitVisible(locator, timeoutMs = 1000) {
  return locator
    .waitFor({ state: "visible", timeout: timeoutMs })
    .then(() => true)
    .catch(() => false);
}

// Millisecond-precision timestamp for the handful of log lines in the
// critical race window, so a future failure is diagnosable straight from the
// GitHub Actions log view (no need to export anything).
function ts() {
  return new Date().toISOString();
}
