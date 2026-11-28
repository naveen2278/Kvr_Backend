import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import prisma from '../config/db';

dotenv.config();

/**
 * npm run db:inspect
 * Lists every collection in the connected database with its document count and the fields found in a sample
 * document, and flags collections/fields the Prisma schema does not know about. Paste the output back to Claude.
 */
async function main() {
  await prisma.$connect();
  const schema = fs.readFileSync(path.join(__dirname, '../../prisma/schema.prisma'), 'utf8');
  const models: Record<string, Set<string>> = {};
  for (const m of schema.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
    const fields = new Set<string>();
    for (const line of m[2].split('\n')) {
      const f = line.trim().match(/^(\w+)\s+\S+/);
      if (f && !line.trim().startsWith('@@') && !line.trim().startsWith('//')) fields.add(f[1] === 'id' ? '_id' : f[1]);
    }
    const mapped = m[2].match(/@@map\("([^"]+)"\)/);
    models[mapped ? mapped[1] : m[1]] = fields;
  }

  const listed: any = await prisma.$runCommandRaw({ listCollections: 1, nameOnly: true });
  const names: string[] = (listed.cursor?.firstBatch || []).map((c: any) => c.name).filter((n: string) => !n.startsWith('system.'));
  console.log(`Collections in database (${names.length}):\n`);

  for (const name of names.sort()) {
    const count: any = await prisma.$runCommandRaw({ count: name });
    const sample: any = await prisma.$runCommandRaw({ find: name, limit: 1 });
    const doc = sample.cursor?.firstBatch?.[0] || {};
    const keys = Object.keys(doc);
    const known = models[name];
    let status = 'NOT in Prisma schema';
    let extra = '';
    if (known) {
      status = 'in schema';
      const unknown = keys.filter((k) => !known.has(k));
      if (unknown.length) extra = `  fields NOT in schema: ${unknown.join(', ')}`;
    }
    console.log(`- ${name}  [${count.n} docs]  ${status}`);
    console.log(`    fields: ${keys.join(', ') || '(empty)'}`);
    if (extra) console.log(extra);
  }
  const missing = Object.keys(models).filter((m) => !names.includes(m));
  if (missing.length) console.log(`\nSchema models with no collection yet: ${missing.join(', ')}  (run: npx prisma db push)`);
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error('Inspect failed:', e.message);
  process.exit(1);
});
