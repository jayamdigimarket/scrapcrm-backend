// FIFO costing (oldest stock is sold first; remaining stock is valued at the newest purchase prices).
// Old note (superseded):
//  - Purchase : new avg = (stock x avg + qty x cost) / (stock + qty)
//  - Sale     : stock goes down, average stays the same; cost of goods sold = qty x avg at that moment
//  - Production: input is used at its average; output carries that cost (wastage cost is absorbed)
//  - Adjustment / credit-note return: stock moves at the current average
// If stock is zero (or below) when a purchase arrives, the average restarts at the new purchase cost.
const db = require('./db');

async function movingAverage(branch, conn) {
  const q = (conn || db);
  const [mats] = await q.query('SELECT id, purchase_rate FROM materials WHERE branch_id=?', [branch]);
  const [pur] = await q.query(
    `SELECT pi.material_id, pi.quantity, pi.taxable_value, p.purchase_date d, p.id oid
     FROM purchase_items pi JOIN purchases p ON p.id=pi.purchase_id WHERE p.branch_id=?`, [branch]);
  let sales;
  try {
    [sales] = await q.query(
      `SELECT ii.material_id, ii.quantity, i.invoice_date d, i.id oid
       FROM invoice_items ii JOIN invoices i ON i.id=ii.invoice_id
       WHERE i.branch_id=? AND COALESCE(i.is_cancelled,0)=0`, [branch]);
  } catch (e) {
    [sales] = await q.query(
      `SELECT ii.material_id, ii.quantity, i.invoice_date d, i.id oid
       FROM invoice_items ii JOIN invoices i ON i.id=ii.invoice_id WHERE i.branch_id=?`, [branch]);
  }
  const [prod] = await q.query('SELECT * FROM production_entries WHERE branch_id=?', [branch]);
  const [adj] = await q.query(
    "SELECT material_id, quantity, movement_date d, id oid FROM stock_movements WHERE branch_id=? AND movement_type='Adjustment'", [branch]);

  const ev = [];
  pur.forEach(r => ev.push({ k: 0, t: 'P', d: r.d, oid: r.oid, m: r.material_id, qty: +r.quantity, cost: +r.taxable_value }));
  prod.forEach(r => ev.push({ k: 1, t: 'PR', d: r.production_date, oid: r.id, r }));
  adj.forEach(r => ev.push({ k: 1, t: 'A', d: r.d, oid: r.oid, m: r.material_id, qty: +r.quantity }));
  sales.forEach(r => ev.push({ k: 2, t: 'S', d: r.d, oid: r.oid, m: r.material_id, qty: +r.quantity }));
  const day = x => String(x instanceof Date ? x.toISOString() : x).slice(0, 10);
  ev.sort((a, b) => day(a.d).localeCompare(day(b.d)) || a.k - b.k || a.oid - b.oid);

  // FIFO layers per material: oldest purchases are sold first, so the stock that is left
// is valued at the price of the newest purchases.
  const st = {};
  mats.forEach(m => { st[m.id] = { layers: [], last: +m.purchase_rate || 0 }; });
  const get = id => (st[id] = st[id] || { layers: [], last: 0 });
  const receive = (s, qty, totalCost) => {
    if (qty <= 0) return;
    const unit = totalCost / qty;
    s.layers.push({ qty, unit });
    s.last = unit;
  };
  // take qty from the oldest layers; anything beyond the layers is costed at the last known unit cost
  const consume = (s, qty) => {
    let need = qty, cost = 0;
    while (need > 1e-9 && s.layers.length) {
      const L = s.layers[0];
      const take = Math.min(L.qty, need);
      cost += take * L.unit; L.qty -= take; need -= take;
      if (L.qty <= 1e-9) s.layers.shift();
    }
    if (need > 1e-9) cost += need * s.last;
    return cost;
  };
  const cogs = []; // { date, material_id, qty, cost }
  for (const e of ev) {
    if (e.t === 'P') receive(get(e.m), e.qty, e.cost);
    else if (e.t === 'A') {
      const s = get(e.m);
      if (e.qty >= 0) receive(s, e.qty, e.qty * s.last); else consume(s, -e.qty);
    } else if (e.t === 'S') {
      const s = get(e.m);
      cogs.push({ date: day(e.d), material_id: e.m, qty: e.qty, cost: consume(s, e.qty) });
    } else if (e.t === 'PR') {
      const inCost = consume(get(e.r.input_material_id), +e.r.input_quantity);
      receive(get(e.r.output_material_id), +e.r.output_quantity, inCost);
    }
  }
  const avg = {};
  Object.keys(st).forEach(id => {
    const s = st[id];
    const q = s.layers.reduce((x, L) => x + L.qty, 0);
    avg[id] = q > 0 ? s.layers.reduce((x, L) => x + L.qty * L.unit, 0) / q : s.last;
  });
  return { avg, cogs };
}

// Cost of goods sold between two dates (inclusive, yyyy-mm-dd)
function cogsBetween(cogs, from, to) {
  return cogs.filter(c => c.date >= String(from).slice(0, 10) && c.date <= String(to).slice(0, 10))
             .reduce((s, c) => s + c.cost, 0);
}

module.exports = { movingAverage, cogsBetween };
