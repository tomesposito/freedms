import { readFileSync } from 'node:fs';
import { outboundFromEnv } from '../packages/api/src/outbound.js';

const [command, value, reason, ...extra] = process.argv.slice(2);
const outbound = outboundFromEnv();
try {
  if (!value || extra.length || (command === 'suppress' ? !reason : reason !== undefined) ||
      !['review', 'unsubscribe', 'suppress'].includes(command)) {
    throw new Error('Usage: node --import tsx scripts/outbound.ts review batch.json | unsubscribe email | suppress email reason');
  }
  const result = command === 'review' ? outbound.review(JSON.parse(readFileSync(value, 'utf8')))
    : command === 'unsubscribe' ? outbound.unsubscribe(value) : outbound.suppress(value, reason);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
