import type { SafeFetchError } from "@omnidotdev/providers/net";

/**
 * Failures of the import proxy. A user-supplied URL is fetched server-side, so
 * it goes through the shared SSRF guard (@omnidotdev/providers/net), which
 * refuses internal and cloud-metadata addresses, resolves the host and checks
 * every answer, and connects only to the checked address (no DNS rebinding).
 * Its refusals become ImportErrors here, in the import proxy's own words
 */

/** A user-safe import failure. The message is generic; detail is logged server-side. */
export class ImportError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ImportError";
    this.status = status;
  }
}

/** A shared-guard refusal as the import proxy's message and HTTP status */
export const importErrorFrom = (err: SafeFetchError): ImportError => {
  switch (err.code) {
    case "invalid_url":
      return new ImportError("That does not look like a valid URL.");
    case "scheme_not_allowed":
      return new ImportError("Only http(s) URLs can be imported.");
    case "credentials_in_url":
      return new ImportError("URLs with embedded credentials are not allowed.");
    case "blocked_address":
      return new ImportError("That address is not allowed.", 403);
    case "blocked_host":
      return new ImportError("That host is not allowed.", 403);
    case "dns_failed":
      return new ImportError("Could not resolve that host.", 400);
    case "too_many_redirects":
      return new ImportError("That URL redirected too many times.", 400);
    case "too_large":
      return new ImportError("That file is too large to import.", 413);
    case "bad_status":
      return err.status !== undefined && err.status >= 300 && err.status < 400
        ? new ImportError("That URL returned an invalid redirect.", 502)
        : new ImportError("That URL could not be fetched.", 502);
    case "timeout":
    case "network":
      return new ImportError("Could not fetch that URL.", 502);
    default:
      return new ImportError("That URL could not be fetched.", 502);
  }
};
