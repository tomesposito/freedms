// Run once per existing tenant after deploying the index-maintaining writers.
import { DynamoRepositories } from './dynamo.js';
if (!process.env.TABLE_NAME) throw new Error('TABLE_NAME is required');
await new DynamoRepositories(process.env.TABLE_NAME).backfillAvailable(process.argv[2]);
