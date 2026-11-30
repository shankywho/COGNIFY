import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db";
import { logger } from "../../config/logger";

/** Thrown when a previous attempt may already have performed the side effect. */
export class SideEffectOutcomeUnknownError extends Error {
  public readonly retryable = false;
  constructor(key: string) {
    super(
      `A previous attempt of this step started an external action (key ${key}) and did not record the outcome. ` +
        `It was not sent again; check the destination before replaying.`
    );
    this.name = "SideEffectOutcomeUnknownError";
  }
}

/**
 * At-most-once wrapper for external actions that the receiver cannot
 * deduplicate (Slack, Notion, Sheets).
 *
 * A row keyed by the step's idempotency key is written before the action
 * runs and filled with the result after. On a retry:
 * - result recorded: the action already happened; return the stored result.
 * - no result: a worker died mid-action; refuse to resend.
 * If the action itself throws, the row is removed so a retry may try again.
 */
export const sideEffects = {
  async once<T>(key: string, runId: string, nodeId: string, action: () => Promise<T>): Promise<T> {
    try {
      await prisma.sideEffect.create({ data: { key, runId, nodeId } });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
      const existing = await prisma.sideEffect.findUnique({ where: { key } });
      if (existing?.result != null) {
        logger.info(`Side effect ${key} already performed; returning recorded result`);
        return existing.result as T;
      }
      throw new SideEffectOutcomeUnknownError(key);
    }

    let result: T;
    try {
      result = await action();
    } catch (err) {
      await prisma.sideEffect.delete({ where: { key } }).catch(() => undefined);
      throw err;
    }
    await prisma.sideEffect.update({
      where: { key },
      data: { result: (result ?? null) as Prisma.InputJsonValue },
    });
    return result;
  },
};
