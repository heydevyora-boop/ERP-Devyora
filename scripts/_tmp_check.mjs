import pg from 'pg';
import dotenv from 'dotenv';
dotenv.config({ path: '.env' });
const url = process.env.ERP_DATABASE_URL;
console.log('connecting to', url.replace(/:[^:@/]*@/, ':***@'));
const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
  const res = await client.query('select 1 as ok');
  console.log('SELECT 1 ->', res.rows);
} catch (e) {
  console.log('connect error:', e.message);
} finally {
  await client.end().catch(()=>{});
}
