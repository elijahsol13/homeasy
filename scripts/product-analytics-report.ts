import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { buildProductAnalyticsReport } from '../src/services/product-analytics-report';

const { values } = parseArgs({ options: {
  db: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
} });
if (!values.db || !values.from || !values.to) {
  throw new Error('Usage: product-analytics-report --db PATH --from YYYY-MM-DD --to YYYY-MM-DD');
}
const db = new DatabaseSync(values.db, { readOnly: true });
try {
  console.log(JSON.stringify({ period: { from: values.from, to: values.to, timezone: 'Asia/Phnom_Penh' }, ...buildProductAnalyticsReport(db, values.from, values.to) }, null, 2));
} finally {
  db.close();
}
