import fs from 'fs';
import path from 'path';
import readline from 'readline';

/**
 * npm run db:set
 * Asks for the Atlas username + password and writes a correctly URL-encoded
 * DATABASE_URL into .env (special characters such as @ # / : are the usual cause of "bad auth").
 */
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const lines = rl[Symbol.asyncIterator]();
const ask = async (q: string) => {
  process.stdout.write(q);
  const r = await lines.next();
  return r.done ? '' : String(r.value).trim();
};

async function main() {
  console.log('Atlas cluster: careerblitz.zkjrg.mongodb.net   Database: kvrb_Att\n');
  const user = await ask('Atlas database username: ');
  const pass = await ask('Atlas database password (typed as-is, no encoding needed): ');
  rl.close();
  if (!user || !pass) {
    console.error('Username and password are both required.');
    process.exit(1);
  }
  const url = `mongodb+srv://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@careerblitz.zkjrg.mongodb.net/kvrb_Att?retryWrites=true&w=majority&appName=careerblitz`;
  const envPath = path.resolve(__dirname, '../../.env');
  let env = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const line = `DATABASE_URL="${url}"`;
  env = /^DATABASE_URL=.*$/m.test(env) ? env.replace(/^DATABASE_URL=.*$/m, () => line) : `${env.trimEnd()}\n${line}\n`;
  fs.writeFileSync(envPath, env);
  console.log('\n.env updated. Now run: npm run db:check');
}

main();
