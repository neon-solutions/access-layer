import type { EmailSender } from "./contracts.ts";

/** Sends email with Resend. */
export const resend = (options: {
  readonly apiKey: string;
  readonly from: string;
}): EmailSender => ({
  send: async ({ to, subject, text }) => {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ from: options.from, to, subject, text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(
        `Resend answered ${response.status}: ${(await response.text()).slice(0, 500)}`,
      );
    }
  },
});
