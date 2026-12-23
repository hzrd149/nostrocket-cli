import { expect } from "@std/expect";
import { dateLocale, type DateView, formatDate, localDates, relative } from "../dates.ts";

const at = (iso: string) => Date.parse(iso) / 1000;
const NOW = at("2026-12-24T16:37:30Z");
const US: DateView = { locale: "en-US", zone: "America/Chicago", now: NOW };
const MINUTE = 60, HOUR = 3600, DAY = 86_400;

Deno.test("relative: units change at their boundaries, in both directions, and round down", () => {
  const cases: [number, string, string][] = [
    [0, "just now", "just now"],
    [59, "just now", "in less than a minute"],
    [MINUTE, "1 minute ago", "in 1 minute"],
    [HOUR - 1, "59 minutes ago", "in 59 minutes"],
    [HOUR, "1 hour ago", "in 1 hour"],
    [DAY - 1, "23 hours ago", "in 23 hours"],
    [DAY, "1 day ago", "in 1 day"],
    [30 * DAY - 1, "29 days ago", "in 29 days"],
    [30 * DAY, "1 month ago", "in 1 month"],
    [61 * DAY, "2 months ago", "in 2 months"],
    [365 * DAY - 1, "11 months ago", "in 11 months"],
    [365 * DAY, "1 year ago", "in 1 year"],
    [731 * DAY, "2 years ago", "in 2 years"],
  ];
  for (const [distance, past, future] of cases) {
    expect([distance, relative(NOW - distance, NOW), relative(NOW + distance, NOW)]).toEqual([distance, past, future]);
  }
});

Deno.test("dateLocale: LC_ALL, LC_TIME, LANG in this order; anything unusable is US English", () => {
  const locale = (env: Record<string, string>) => dateLocale((name) => env[name]);
  expect(locale({ LC_ALL: "de_DE.UTF-8", LC_TIME: "fr_FR.UTF-8", LANG: "ja_JP.UTF-8" })).toBe("de-DE");
  expect(locale({ LC_ALL: "", LC_TIME: "en_DK.UTF-8", LANG: "ja_JP.UTF-8" })).toBe("en-DK");
  expect(locale({ LC_MESSAGES: "fr_FR.UTF-8", LANG: "ja_JP" })).toBe("ja-JP");
  expect(locale({ LANG: "de_DE@euro" })).toBe("de-DE");
  // As in the C library, one that is set but unusable does not make way for the next.
  expect(locale({ LC_ALL: "C", LANG: "de_DE.UTF-8" })).toBe("en-US");
  for (const LANG of ["", "C", "C.UTF-8", "POSIX", "xx_XX.UTF-8", "xx@bad", "not a locale", "../../etc", "_", "🚀"]) {
    expect([LANG, locale({ LANG })]).toEqual([LANG, "en-US"]);
  }
  expect(locale({})).toBe("en-US");
});

Deno.test("formatDate: locale, zone and form, without odd whitespace or direction marks", () => {
  const seconds = NOW - 3 * DAY;
  expect(formatDate(seconds, "full", US)).toBe("12/21/2026, 10:37 AM (3 days ago)");
  expect(formatDate(seconds, "short", US)).toBe("12/21/2026 (3 days ago)");
  expect(formatDate(seconds, "exact", US)).toBe("12/21/2026, 10:37:30 AM (3 days ago)");
  expect(formatDate(NOW - 5, "exact", US)).toBe("12/24/2026, 10:37:25 AM");
  expect(formatDate(NOW + 23 * HOUR, "full", US)).toBe("12/25/2026, 9:37 AM (in 23 hours)");
  expect(formatDate(seconds, "full", { ...US, locale: "de-DE", zone: "Europe/Berlin" }))
    .toBe("21.12.2026, 17:37 (3 days ago)");
  expect(formatDate(at("2026-12-24T06:05:00Z"), "full", { ...US, locale: "de-DE", zone: "Europe/Berlin" }))
    .toBe("24.12.2026, 07:05 (10 hours ago)");
  expect(formatDate(seconds, "full", { ...US, locale: "sv-SE", zone: "UTC" })).toBe("2026-12-21 16:37 (3 days ago)");
  expect(formatDate(at("2026-12-24T03:00:00Z"), "short", US)).toBe("12/23/2026 (13 hours ago)");
  for (const locale of ["ar-EG", "fa-IR", "he-IL", "fr-FR", "ja-JP", "en-AU"]) {
    // deno-lint-ignore no-control-regex
    expect(formatDate(seconds, "exact", { ...US, locale })).not.toMatch(/(?! )\p{Z}|\p{Cf}|[\x00-\x1f]/u);
  }
});

Deno.test("formatDate: a change to summer time moves the clock, not the distance", () => {
  const view = { ...US, now: at("2026-03-08T09:30:00Z") };
  expect(formatDate(at("2026-03-08T07:30:00Z"), "full", view)).toBe("3/8/2026, 1:30 AM (2 hours ago)");
  expect(formatDate(at("2026-03-08T08:30:00Z"), "full", view)).toBe("3/8/2026, 3:30 AM (1 hour ago)");
});

Deno.test("formatDate: missing and impossible times", () => {
  expect(formatDate(undefined, "full", US)).toBe("");
  for (const seconds of [1e15, NaN, Infinity]) expect(formatDate(seconds, "full", US)).toBe("invalid date");
});

Deno.test("localDates: the daemon's dates become local; quotes, commands and other numbers stay", () => {
  const local = (text: string, form?: "short") => localDates(text, form, US);
  expect(local("claimed by npub1x (until 2026-12-25T16:37:00Z)"))
    .toBe("claimed by npub1x (until 12/25/2026, 10:37 AM, in 23 hours)");
  expect(local("claimed by npub1x (until 2026-12-25T16:37:00Z)", "short"))
    .toBe("claimed by npub1x (until 12/25/2026, in 23 hours)");
  expect(local("offline: showing the cache from 2026-12-24T16:30:00Z"))
    .toBe("offline: showing the cache from 12/24/2026, 10:30 AM (7 minutes ago)");
  // A UTC day stays that day, west of Greenwich too.
  expect(local("1 claim ran out, the last made on 2026-12-20.")).toBe(
    "1 claim ran out, the last made on 12/20/2026 (4 days ago).",
  );
  expect(local("Nothing since 2026-12-24.")).toBe("Nothing since 12/24/2026 (today).");
  for (
    const same of [
      '"until 2026-12-25T16:37:00Z" matches 2 problems',
      "Run `nostrocket next --updated-since 2026-12-25T16:37:00Z`",
      "nostrocket next --since 2026-12-25",
      "from 2026-99-99T00:00:00Z",
      "from 2026-12-25-beta",
      "release 2026-12-25",
    ]
  ) expect(local(same)).toBe(same);
});
