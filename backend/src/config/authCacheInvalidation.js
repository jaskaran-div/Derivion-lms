/**
 * The auth middleware caches each user's sign-in state for a few seconds (see middleware/auth).
 * This Prisma extension clears that entry on every write to a user row, from any code path
 * (transactions included), so deactivation, role and password changes and a sign-in on another
 * device take effect on the very next request.
 */
const cache = require('./cache');

const USER_WRITES = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);

const forgetUsers = (args, result) => {
  const id = args?.where?.id ?? result?.id;
  if (typeof id === 'string') return cache.del(cache.AUTH_USER_PREFIX + id);
  return cache.delPrefix(cache.AUTH_USER_PREFIX); // bulk or non-id write: clear them all
};

const userWriteHook = async ({ operation, args, query }) => {
  const result = await query(args);
  if (USER_WRITES.has(operation)) {
    await forgetUsers(args, result);
    // Again shortly after, in case a request re-read the row before a surrounding transaction committed
    setTimeout(() => forgetUsers(args, result), 1500).unref();
  }
  return result;
};

const withAuthCacheInvalidation = (client) => client.$extends({
  query: { user: { $allOperations: userWriteHook } },
});

module.exports = { withAuthCacheInvalidation, forgetUsers, userWriteHook, USER_WRITES };
