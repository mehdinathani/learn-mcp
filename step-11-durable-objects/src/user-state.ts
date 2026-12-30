import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName, type Tenant } from "./tenant";

/**
 * One Durable Object per signed-in user, holding the short-lived state that
 * must be exact across calls:
 *
 * - a draft order built across several MCP tool calls, and
 * - the timestamps of the user's recent write-tool calls for the rate limit.
 *
 * Both live in the object's own SQLite-backed storage, so they survive a
 * restart of the object. The Worker never keeps them in module memory: copies
 * of the Worker come and go, and two requests for the same user must reach the
 * same object every time.
 */

export const MAX_DRAFT_LINES = 50;
export const MAX_DRAFT_QUANTITY = 100_000;
export const WRITE_LIMIT_PER_MINUTE = 20;

const WRITE_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const DRAFT_KEY = "draft";
const RATE_KEY = "writeCalls";

export type DraftLine = { product: string; quantity: number };

export type DraftOrder = {
  customer: string | null;
  orderNumber: string | null;
  orderedOn: string | null;
  lines: DraftLine[];
  updatedAt: number;
  version: number;
};

export type AddToDraftInput = {
  customer?: string;
  orderNumber?: string;
  orderedOn?: string;
  product: string;
  quantity: number;
};

export type AddToDraftResult =
  | { ok: true; draft: DraftOrder }
  | { ok: false; error: string };

export type RateLimitResult =
  | { allowed: true; limit: number; remaining: number }
  | { allowed: false; limit: number; retryAfterSeconds: number };

export type ClearDraftResult = { cleared: boolean };

/**
 * Returns the stub for one signed-in user's object. The name comes only from
 * the verified company and user in the tenant context, never from tool input,
 * so the same account in two companies gets two separate objects.
 */
export function userStateFor(
  tenant: Pick<Tenant, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const id = env.USER_STATE.idFromName(tenantObjectName(tenant));
  // The generated binding type is untyped because it names this Worker by
  // string in cloudflare.config.ts; the cast restores the class's RPC methods.
  return env.USER_STATE.get(id) as unknown as DurableObjectStub<UserState>;
}

export class UserState extends DurableObject {
  /**
   * Adds one product to the draft and records the last change time. If the
   * product already has a line, the quantities are added together. The tool
   * handler calls this only after the user's write limit allows the call.
   *
   * The read-modify-write runs in one storage transaction. The object handles
   * requests one at a time, and the transaction retry makes that guarantee
   * explicit: two simultaneous adds cannot both read the same old draft and
   * overwrite each other.
   */
  async addToDraft(input: AddToDraftInput): Promise<AddToDraftResult> {
    const product = input.product.trim();
    if (product === "") return { ok: false, error: "The product name cannot be blank." };
    if (!Number.isInteger(input.quantity) || input.quantity < 1) {
      return { ok: false, error: "The quantity must be a whole number of at least 1." };
    }

    return await this.ctx.storage.transaction(async (txn) => {
      const now = Date.now();
      const current = await txn.get<DraftOrder>(DRAFT_KEY);
      const live = current && now - current.updatedAt < DRAFT_TTL_MS ? current : null;
      const draft: DraftOrder = live ?? {
        customer: null,
        orderNumber: null,
        orderedOn: null,
        lines: [],
        updatedAt: 0,
        version: 0,
      };

      if (input.customer !== undefined) draft.customer = input.customer.trim();
      if (input.orderNumber !== undefined) draft.orderNumber = input.orderNumber;
      if (input.orderedOn !== undefined) draft.orderedOn = input.orderedOn;

      const existing = draft.lines.find(
        (line) => line.product.toLowerCase() === product.toLowerCase(),
      );
      if (existing) {
        const quantity = existing.quantity + input.quantity;
        if (quantity > MAX_DRAFT_QUANTITY) {
          return {
            ok: false,
            error: `This draft would have ${quantity} units of "${product}". A line can hold at most ${MAX_DRAFT_QUANTITY}.`,
          };
        }
        existing.quantity = quantity;
      } else {
        if (draft.lines.length >= MAX_DRAFT_LINES) {
          return {
            ok: false,
            error: `A draft can hold at most ${MAX_DRAFT_LINES} product lines. Submit or clear it before adding more.`,
          };
        }
        draft.lines.push({ product, quantity: input.quantity });
      }

      draft.updatedAt = now;
      draft.version += 1;
      await txn.put(DRAFT_KEY, draft);
      await txn.setAlarm(now + DRAFT_TTL_MS);
      return { ok: true, draft };
    });
  }

  /**
   * Returns this user's draft, or null when there is none. A draft older than
   * 24 hours is removed even if its alarm was delayed.
   */
  async getDraft(): Promise<DraftOrder | null> {
    return await this.ctx.storage.transaction(async (txn) => {
      const draft = await txn.get<DraftOrder>(DRAFT_KEY);
      if (!draft) return null;
      if (Date.now() - draft.updatedAt >= DRAFT_TTL_MS) {
        await txn.delete(DRAFT_KEY);
        await txn.deleteAlarm();
        return null;
      }
      return draft;
    });
  }

  /**
   * Deletes the draft when it has been untouched for 24 hours. Returns true
   * when a draft was cleared. Useful to the alarm and to reads (in case an
   * alarm was delayed), and accepts `now` so tests can check the deadline.
   */
  async expireStaleDraft(now: number = Date.now()): Promise<boolean> {
    return await this.ctx.storage.transaction(async (txn) => {
      const draft = await txn.get<DraftOrder>(DRAFT_KEY);
      if (!draft) return false;
      if (now - draft.updatedAt < DRAFT_TTL_MS) return false;
      await txn.delete(DRAFT_KEY);
      await txn.deleteAlarm();
      return true;
    });
  }

  /**
   * Clears the draft. When `expectedVersion` is given, the draft is cleared
   * only if it has not changed since it was read, so a submit that finished
   * later cannot discard a line the user added in the meantime.
   */
  async clearDraft(options: { expectedVersion?: number } = {}): Promise<ClearDraftResult> {
    return await this.ctx.storage.transaction(async (txn) => {
      const draft = await txn.get<DraftOrder>(DRAFT_KEY);
      if (!draft) return { cleared: false };
      if (options.expectedVersion !== undefined && draft.version !== options.expectedVersion) {
        return { cleared: false };
      }
      await txn.delete(DRAFT_KEY);
      await txn.deleteAlarm();
      return { cleared: true };
    });
  }

  /**
   * Counts one write-tool call if fewer than 20 were made in the last minute.
   * The read-modify-write runs in one storage transaction, so two truly
   * simultaneous calls cannot both read the same old count and slip past the
   * limit.
   */
  async checkRateLimit(): Promise<RateLimitResult> {
    return await this.ctx.storage.transaction(async (txn) => {
      const now = Date.now();
      const stored = (await txn.get<number[]>(RATE_KEY)) ?? [];
      const recent = stored.filter((time) => now - time < WRITE_WINDOW_MS);

      if (recent.length >= WRITE_LIMIT_PER_MINUTE) {
        const oldest = recent[0]!;
        const retryAfterMs = oldest + WRITE_WINDOW_MS - now;
        return {
          allowed: false,
          limit: WRITE_LIMIT_PER_MINUTE,
          retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        };
      }

      recent.push(now);
      await txn.put(RATE_KEY, recent);
      return {
        allowed: true,
        limit: WRITE_LIMIT_PER_MINUTE,
        remaining: WRITE_LIMIT_PER_MINUTE - recent.length,
      };
    });
  }

  /**
   * Runs when the draft's 24-hour alarm fires. The object is woken for this
   * call, clears an untouched draft, and can then go idle again. If the draft
   * was changed after the alarm was set, it reschedules for the new deadline.
   */
  async alarm(): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const draft = await txn.get<DraftOrder>(DRAFT_KEY);
      if (!draft) {
        await txn.deleteAlarm();
        return;
      }

      const now = Date.now();
      if (now - draft.updatedAt >= DRAFT_TTL_MS) {
        await txn.delete(DRAFT_KEY);
        await txn.deleteAlarm();
        return;
      }

      // The draft changed after this alarm was scheduled: wait for the new
      // deadline measured from its latest change.
      await txn.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
    });
  }
}
