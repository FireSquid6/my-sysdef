/** Untrusted text must never become terminal control sequences, including bidi controls. */
export const terminalSafe = (value: string): string =>
  value.replace(
    /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
