import mongoose from "mongoose";
import { logger } from "./logger.js";

/**
 * Detects whether the active MongoDB connection supports multi-document ACID transactions
 * (replica set or mongos). When supported, runs `work(session)` inside `session.withTransaction`.
 * On standalone MongoDB or unconnected test harnesses, runs `work(null)` using atomic single-document ops.
 */
export async function supportsMongoTransactions() {
  try {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      return false;
    }
    const admin = mongoose.connection.db.admin();
    const hello = await admin.command({ hello: 1 }).catch(() => admin.command({ isMaster: 1 }));
    return Boolean(hello?.setName || hello?.msg === "isdbgrid");
  } catch {
    return false;
  }
}

export async function withTransaction(work, { requestId } = {}) {
  const txSupported = await supportsMongoTransactions();
  if (!txSupported) {
    logger.warn("mongodb_transactions_unavailable", {
      requestId,
      reason: "Deployment is standalone or disconnected; falling back to atomic operations + compensating rollback.",
    });
    return work(null, { transactional: false });
  }

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session, { transactional: true });
    });
    return result;
  } finally {
    await session.endSession();
  }
}
