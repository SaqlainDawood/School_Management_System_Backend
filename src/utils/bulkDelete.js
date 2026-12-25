import mongoose from 'mongoose';

export const MAX_BULK_DELETE = 500;

/** Validate and de-duplicate the `ids` array of a bulk delete request. */
export const parseBulkIds = (ids) => {
  if (!Array.isArray(ids) || ids.length === 0) return { error: 'Select at least one record to delete' };
  if (ids.length > MAX_BULK_DELETE) return { error: `You can delete at most ${MAX_BULK_DELETE} records at once` };
  if (ids.some((id) => typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id))) {
    return { error: 'One or more selected IDs are invalid. Nothing was deleted.' };
  }
  return { ids: [...new Set(ids.map((id) => id.toLowerCase()))] };
};

const noTransactions = (error) =>
  error?.code === 20 || /Transaction numbers are only allowed|does not support transactions/i.test(error?.message || '');

/**
 * Run `work(session)` in a transaction. A standalone MongoDB cannot do
 * transactions, so there it runs without one. Callers therefore delete the
 * parent records last, which keeps a failed run safe to repeat.
 */
export const runAtomic = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } catch (error) {
    if (!noTransactions(error)) throw error;
    return work(null);
  } finally {
    await session.endSession();
  }
};
