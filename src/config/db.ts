import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient({
  log: ['warn', 'error'],
  // Cloud MongoDB (Atlas) round-trips are slow; the 5 s default expired during multi-step saves (e.g. a supervisor with 3 shops).
  transactionOptions: { maxWait: 15000, timeout: 60000 },
});

export default prisma;
