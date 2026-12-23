// Text safety shared by every surface: secrets never leave in messages, and relay text never drives a terminal.

const SECRETS: [RegExp, string][] = [
  [/\bnsec1[02-9ac-hj-np-z]+/gi, "nsec1…"],
  [/\bncryptsec1[02-9ac-hj-np-z]+/gi, "ncryptsec1…"],
  [/\bnbunksec1[02-9ac-hj-np-z]+/gi, "nbunksec1…"],
  [/\bbunker:\/\/[^\s"'`]+/gi, "bunker://…"],
  [/\bnostrconnect:\/\/[^\s"'`]+/gi, "nostrconnect://…"],
];

/** Mask private keys and remote-signer credentials in a message, plus any `known` secret strings. */
export function redact(text: string, known: readonly (string | undefined)[] = []): string {
  for (const secret of known) if (secret && secret.length >= 4) text = text.replaceAll(secret, "…");
  for (const [pattern, mask] of SECRETS) text = text.replace(pattern, mask);
  return text;
}

// C0 and C1 controls, DEL, and the bidirectional overrides that can reorder what a terminal shows.
// deno-lint-ignore no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** One line of untrusted text for a terminal: line breaks and tabs become spaces, other control characters vanish. */
export function cleanLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(CONTROLS, "");
}

/** Multi-line untrusted text for a terminal: keeps `\n` and `\t`, drops every other control character. */
export function cleanText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(CONTROLS, (c) => c === "\n" || c === "\t" ? c : "");
}
