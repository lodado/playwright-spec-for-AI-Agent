/**
 * Email addresses in what an agent wrote — Core.
 *
 * An agent that reads an account is told to keep people out of its answer, and
 * may forget it. What it writes reaches people who have no business with the
 * account: in an issue, in a Slack message, in the log of a CI job.
 */

/** It starts only where a name can start, or a long text without an address would take minutes. */
const EMAIL_ADDRESS = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.(?:[a-z]{2,}|\p{L}{2,})/giu;

/** @param {string} text */
export function maskEmailAddresses(text) {
  return text.replace(EMAIL_ADDRESS, "[email address]");
}
