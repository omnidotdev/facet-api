/**
 * Client for the Omni platform GraphQL API (omni-api) consent mutation.
 *
 * omni-api owns the per-purpose consent ledger: a current-state
 * `consent_record` plus an append-only `consent_event` audit log (GDPR Art. 7).
 * The `ai_training` purpose is the account-wide "Help improve Omni's AI"
 * switch, shared by every Omni product. Each decision is carried onto the
 * user's Gatekeeper account, which emits it as the `ai_training` claim that
 * Facet reads back (see `resolveAiTrainingConsent`) and that the AI gateway
 * checks before keeping anything. Facet stores no copy of its own.
 *
 * The call is made server-side (no CORS) and carries the signed-in user's own
 * Gatekeeper access token, which omni-api resolves (via the userinfo endpoint)
 * to the user the decision belongs to. The ledger is the only record, so a
 * failed write throws and the caller reports it to the user.
 */

/** The platform consent purpose behind the account-wide AI-training switch. */
const AI_TRAINING_PURPOSE_KEY = "ai_training";

/** The source recorded on the central audit event for a Facet-origin change. */
const CONSENT_SOURCE = "facet";

const SET_CONSENT_MUTATION = `
  mutation FacetSetConsent($input: SetConsentInput!) {
    setConsent(input: $input) {
      purposeKey
      granted
    }
  }
`;

interface PlatformConsentClient {
  /**
   * Record one AI-training consent change in the ledger for the user the
   * access token identifies. Resolves on success; throws on any non-success
   */
  setConsent: (accessToken: string, granted: boolean) => Promise<void>;
}

/** Build a platform consent client for the given omni-api GraphQL endpoint */
export const createPlatformConsentClient = (
  endpoint: string,
): PlatformConsentClient => ({
  async setConsent(accessToken, granted) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        query: SET_CONSENT_MUTATION,
        variables: {
          input: {
            purposeKey: AI_TRAINING_PURPOSE_KEY,
            granted,
            source: CONSENT_SOURCE,
          },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw Object.assign(
        new Error(`platform consent API error: ${response.status}`),
        { status: response.status },
      );
    }

    const json = (await response.json()) as {
      errors?: Array<{ message?: string }>;
    };
    if (json.errors?.length) {
      throw new Error(
        json.errors[0]?.message ?? "platform consent request failed",
      );
    }
  },
});
