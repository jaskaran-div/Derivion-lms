const { PrismaClient } = require('@prisma/client');
const { withAuthCacheInvalidation } = require('./authCacheInvalidation');

let prisma;

if (process.env.NODE_ENV === 'production') {
  prisma = withAuthCacheInvalidation(new PrismaClient());
} else {
  if (!global.prisma) {
    // Logging every query is opt-in (PRISMA_LOG_QUERIES=true): it floods the console and slows development
    global.prisma = withAuthCacheInvalidation(new PrismaClient({
      log: process.env.PRISMA_LOG_QUERIES === 'true' ? ['query', 'info', 'warn', 'error'] : ['warn', 'error'],
    }));
  }
  prisma = global.prisma;
}

module.exports = prisma;
