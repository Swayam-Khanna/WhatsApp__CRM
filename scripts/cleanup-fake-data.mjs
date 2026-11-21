import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { getDatabase } from '../lib/mongodb.ts';

const DATA_DIR = path.join(process.cwd(), 'data', 'crm_store');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');

const DEMO_PHONE_PATTERNS = [
  '9816012345',
  '9876543210',
  '9812345678',
  '9418012345',
  '9816055555',
  '9816077777',
  '9816044444',
  '7876881104',
];

const DEMO_NAME_PATTERNS = [
  /Aman Verma/i,
  /Sunita Devi/i,
  /Rohan Sharma/i,
  /Sneha Patel/i,
  /Rahul Mehra/i,
  /Priya Sharma/i,
  /Priya Das/i,
  /Sunil Kumar/i,
  /Amitabh Verma/i,
  /Anil Sharma/i,
  /Kunal Chauhan/i,
  /^test$/i,
];

function isDemoOrder(o) {
  const num = String(o.orderNumber || o.id || '');
  const name = String(o.customerName || '');
  const phone = String(o.customerPhone || '').replace(/\D/g, '');

  if (/ORD-(OPTOUT|IDEMPOTENT|TEST)/i.test(num)) return true;
  if (/LIVE-(CC|SF)-/i.test(num)) return true;
  if (DEMO_NAME_PATTERNS.some((p) => p.test(name))) return true;
  if (DEMO_PHONE_PATTERNS.some((p) => phone.endsWith(p))) return true;
  return false;
}

function isDemoMessage(m) {
  const text = String(m.text || '');
  const name = String(m.customerName || '');
  const from = String(m.from || '').replace(/\D/g, '');
  const to = String(m.to || '').replace(/\D/g, '');

  if (DEMO_NAME_PATTERNS.some((p) => p.test(name))) return true;
  if (DEMO_PHONE_PATTERNS.some((p) => from.endsWith(p) || to.endsWith(p))) return true;
  if (text.includes('Idempotency test') || text.includes('Testing status lifecycle')) return true;
  return false;
}

async function cleanup() {
  console.log("=== 1. CLEANING LOCAL JSON STORES ===");

  if (fs.existsSync(ORDERS_FILE)) {
    const raw = fs.readFileSync(ORDERS_FILE, 'utf-8');
    const orders = JSON.parse(raw);
    const cleanedOrders = orders
      .filter((o) => !isDemoOrder(o))
      .map((o) => {
        const phone = String(o.customerPhone || '').replace(/\D/g, '');
        if (phone.endsWith('7018490629')) {
          return {
            ...o,
            customerName: 'Rajat Katnoria',
            customerPhone: '+91 70184 90629',
          };
        }
        return o;
      });

    fs.writeFileSync(ORDERS_FILE, JSON.stringify(cleanedOrders, null, 2), 'utf-8');
    console.log(`Cleaned orders.json: ${orders.length} -> ${cleanedOrders.length} orders remain.`);
  }

  if (fs.existsSync(MESSAGES_FILE)) {
    const raw = fs.readFileSync(MESSAGES_FILE, 'utf-8');
    const msgs = JSON.parse(raw);
    const cleanedMsgs = msgs
      .filter((m) => !isDemoMessage(m))
      .map((m) => {
        const from = String(m.from || '').replace(/\D/g, '');
        const to = String(m.to || '').replace(/\D/g, '');
        if (from.endsWith('7018490629') || to.endsWith('7018490629')) {
          return {
            ...m,
            customerName: 'Rajat Katnoria',
          };
        }
        return m;
      });

    fs.writeFileSync(MESSAGES_FILE, JSON.stringify(cleanedMsgs, null, 2), 'utf-8');
    console.log(`Cleaned messages.json: ${msgs.length} -> ${cleanedMsgs.length} messages remain.`);
  }

  console.log("\n=== 2. CLEANING MONGODB ATLAS ===");
  try {
    const db = await getDatabase();
    if (db) {
      // 1. Unify all Rajat orders
      const updateOrdersRes = await db.collection('crm_orders').updateMany(
        { customerPhone: { $regex: '7018490629' } },
        { $set: { customerName: 'Rajat Katnoria', customerPhone: '+91 70184 90629' } }
      );
      console.log(`Updated Rajat orders in Atlas: ${updateOrdersRes.modifiedCount}`);

      // 2. Unify all Rajat messages
      const updateMsgsRes = await db.collection('crm_messages').updateMany(
        {
          $or: [
            { from: { $regex: '7018490629' } },
            { to: { $regex: '7018490629' } },
          ],
        },
        { $set: { customerName: 'Rajat Katnoria' } }
      );
      console.log(`Updated Rajat messages in Atlas: ${updateMsgsRes.modifiedCount}`);

      // 3. Delete demo orders
      const delOrdersRes = await db.collection('crm_orders').deleteMany({
        $or: [
          { customerPhone: { $in: DEMO_PHONE_PATTERNS.map((p) => new RegExp(p)) } },
          { customerName: { $in: [/^Aman Verma$/i, /^Sunita Devi$/i, /^Rohan Sharma$/i, /^Sneha Patel$/i, /^Rahul Mehra$/i] } },
          { orderNumber: { $regex: 'ORD-(OPTOUT|IDEMPOTENT|TEST)' } },
          { orderNumber: { $regex: 'LIVE-(CC|SF)-' } },
        ],
      });
      console.log(`Deleted demo orders in Atlas: ${delOrdersRes.deletedCount}`);

      // 4. Delete demo messages
      const delMsgsRes = await db.collection('crm_messages').deleteMany({
        $or: [
          { from: { $in: DEMO_PHONE_PATTERNS.map((p) => new RegExp(p)) } },
          { to: { $in: DEMO_PHONE_PATTERNS.map((p) => new RegExp(p)) } },
          { customerName: { $in: [/^Aman Verma$/i, /^Sunita Devi$/i, /^Rohan Sharma$/i, /^Sneha Patel$/i, /^Rahul Mehra$/i, /^Anil Sharma$/i, /^Kunal Chauhan$/i] } },
        ],
      });
      console.log(`Deleted demo messages in Atlas: ${delMsgsRes.deletedCount}`);

      // 5. Clean up crm_conversations
      await db.collection('crm_conversations').deleteMany({
        phone: { $in: DEMO_PHONE_PATTERNS.map((p) => new RegExp(p)) },
      });
      await db.collection('crm_conversations').updateOne(
        { phone: { $regex: '7018490629' } },
        { $set: { customerName: 'Rajat Katnoria', customerPhone: '+91 70184 90629' } }
      );
    }
  } catch (err) {
    console.warn("MongoDB note:", err.message);
  }

  console.log("Cleanup completed successfully.");
}

cleanup().catch(console.error);
