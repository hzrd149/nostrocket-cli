/**
 * Dates for people: in the locale and time zone of the process that prints them, with how long ago that was. The daemon
 * may run in another environment, and `--json` and MCP keep exact times, so only commands use this.
 */

/** How to write dates. */
export interface DateView {
  locale: string;
  /** An IANA time zone; the process's own when absent. */
  zone?: string;
  /** Unix seconds. */
  now: number;
}

/** `full` has the time of day, `short` is for tables, `exact` has seconds and mentions no distance under a minute. */
export type DateForm = "full" | "short" | "exact";

const FALLBACK = "en-US";
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30.4375 * DAY;
const YEAR = 365.25 * DAY;

/**
 * The locale for dates by the POSIX rules: the first of `LC_ALL`, `LC_TIME` and `LANG` that is not empty. `Intl` by
 * itself goes by `LC_MESSAGES`, not `LC_TIME`. `C`, `POSIX`, none and unknown names give US English.
 */
export function dateLocale(env: (name: string) => string | undefined): string {
  const name = env("LC_ALL") || env("LC_TIME") || env("LANG") || "";
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(name.replace(/[.@].*$/, "").replaceAll("_", "-"))[0] ?? FALLBACK;
  } catch {
    return FALLBACK;
  }
}

let locale: string | undefined;

/** What this process's environment asks for. */
const here = (): DateView => ({
  locale: locale ??= dateLocale((name) => Deno.env.get(name)),
  now: Math.floor(Date.now() / 1000),
});

const words = new Intl.RelativeTimeFormat("en");

/** The distance in the largest unit that fits, rounded down, so that a deadline never looks further away than it is. */
export function relative(at: number, now: number): string {
  const distance = Math.abs(at - now);
  if (distance < MINUTE) return at > now ? "in less than a minute" : "just now";
  const [unit, size]: [Intl.RelativeTimeFormatUnit, number] = distance < HOUR
    ? ["minute", MINUTE]
    : distance < DAY
    ? ["hour", HOUR]
    : distance < 30 * DAY
    ? ["day", DAY]
    : distance < 365 * DAY
    ? ["month", MONTH]
    : ["year", YEAR];
  // 30 days are less than an average month, and 365 less than an average year.
  const count = Math.max(1, Math.floor(distance / size));
  return words.format(at > now ? count : -count, unit);
}

const formats = new Map<string, Intl.DateTimeFormat>();

function absolute(at: number, form: DateForm, { locale, zone }: DateView): string {
  const key = [form, locale, zone].join();
  let format = formats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      // "2-digit" would replace the locale's own form, such as 07:05 by 7:05.
      ...(form === "short" ? {} : { hour: "numeric", minute: "numeric" }),
      ...(form === "exact" ? { second: "numeric" } : {}),
    });
    formats.set(key, format);
  }
  // Some locales use narrow or no-break spaces, or marks for the writing direction.
  return format.format(at * 1000).replace(/\p{Zs}/gu, " ").replace(
    /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    "",
  );
}

/** Join a date and its distance; `inside` brackets already, with a comma. */
const join = (date: string, distance: string, inside = false) =>
  inside ? `${date}, ${distance}` : `${date} (${distance})`;

/** A unix time (seconds) for people; empty when there is none. */
export function formatDate(seconds: number | undefined, form: DateForm = "full", view: DateView = here()): string {
  if (seconds === undefined) return "";
  // Relay events can carry any number.
  if (Number.isNaN(new Date(seconds * 1000).getTime())) return "invalid date";
  const date = absolute(seconds, form, view);
  if (form === "exact" && Math.abs(seconds - view.now) < MINUTE) return date;
  return join(date, relative(seconds, view.now));
}

// Quoted text and commands stay as they are. The words are those that the daemon puts before a date.
const DATES =
  /"[^"]*"|`[^`]*`|(?<=(?<![\w-])(?:from|until|at|dated|on|since) |, )\d{4}-\d\d-\d\d(T\d\d:\d\d:\d\dZ)?(?![\w-])/g;

/**
 * Rewrite the ISO dates in a sentence of the daemon, which has to be the same for every reader in `--json`. Only for
 * texts that the daemon wrote: what people wrote is shown as it is.
 */
export function localDates(text: string, form: DateForm = "full", view: DateView = here()): string {
  return text.replace(DATES, (found, clock: string | undefined, offset: number) => {
    const at = Date.parse(found) / 1000;
    // Also for what is quoted.
    if (Number.isNaN(at) || /^["`]/.test(found)) return found;
    const before = text.slice(0, offset);
    const inside = before.lastIndexOf("(") > before.lastIndexOf(")");
    if (clock) return join(absolute(at, form, view), relative(at, view.now), inside);
    // A day without a time is a UTC day, whatever the zone is here.
    const days = Math.floor(view.now / DAY) - at / DAY;
    const distance = days === 0 ? "today" : relative(at, at + days * DAY);
    return join(absolute(at, "short", { ...view, zone: "UTC" }), distance, inside);
  });
}
