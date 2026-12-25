// Removing a friend's borrowed tool from this computer and from T3 Code.
import { removeT3AcpProvider } from "../t3/config";
import { clock, type AppContext } from "./context";
import { cleanupUsageSourceIfIdle, connectDirectT3, t3Target } from "./t3";

function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
    if (current instanceof Error) {
      if (current.message) parts.push(current.message);
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.length > 0 ? parts.join(": ") : "Something went wrong.";
}

export async function removeBorrowedGrant(context: AppContext, grantId: string): Promise<void> {
  const removed = await context.store.update((state) => {
    const at = state.borrowedGrants.findIndex((borrowed) => borrowed.ticket.grantId === grantId);
    return at >= 0 ? state.borrowedGrants.splice(at, 1)[0] : null;
  });
  if (!removed) return;
  if (removed.direct) {
    // The next share of this tool from them asks first again.
    const { tool } = removed.direct;
    const { lenderNodeId } = removed.ticket;
    await context.store.update((state) => {
      state.accepted = state.accepted.filter((one) => one.peerId !== lenderNodeId || one.tool !== tool);
    });
    await connectDirectT3(context);
    return cleanupUsageSourceIfIdle(context, clock(context));
  }
  const target = t3Target(context);
  if (target) {
    try {
      await removeT3AcpProvider(target.settingsPath, removed.ticket.providerInstanceId);
    } catch (error) {
      throw new Error(
        `It was removed here, but TokenShare couldn't take it out of T3 Code: ${errorChain(error)}`,
      );
    }
  }
  await cleanupUsageSourceIfIdle(context, clock(context));
}

export const remove = removeBorrowedGrant;
