import type { GenerationChargeStore } from "lib/billing/generationChargeStore";
import type {
  ChargeRefundReason,
  GenerationRefunds,
} from "lib/billing/generationRefunds";

/** What refunding a managed answer needs; either absent turns refunds off */
export interface AnswerRefundDeps {
  /** The charges of managed answers the app was given */
  charges?: GenerationChargeStore;
  /** Reverses charges within the workspace's daily refund budget */
  refunds?: GenerationRefunds;
}

const errorText = (err: unknown) =>
  err instanceof Error ? err.message : "unknown error";

/**
 * Refund an answer the app was given whose code then did not run: a repair of
 * that code (`answer_retried`), the app reporting that a generation's last
 * attempt never ran (`generation_failed`), or a result nobody could receive.
 * Only an answer this workspace was really given, in that generation chain,
 * is refunded, and each at most once. Never throws; answers whether a refund
 * went through
 */
export const refundReturnedAnswer = async (
  deps: AnswerRefundDeps,
  answer: { generationId: string; workspaceId: string; code: string },
  reason: ChargeRefundReason,
  logFailure: (reason: string) => void,
): Promise<boolean> => {
  if (!deps.charges || !deps.refunds) return false;
  try {
    const call = await deps.charges.release(
      answer.generationId,
      answer.workspaceId,
      answer.code,
    );
    if (!call) return false;
    return await deps.refunds.refund(answer.workspaceId, [call], reason);
  } catch (err) {
    logFailure(`answer refund failed: ${errorText(err)}`);
    return false;
  }
};
