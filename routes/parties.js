const router = require('express').Router();
const auth   = require('../middleware/auth');
const db     = require('../config/db');

// ── LEDGER HELPERS ────────────────────────────────────────
const num = v => parseFloat(v) || 0;
const pad = n => String(n).padStart(2, '0');
// 'YYYY-MM-DD' for a Date (local parts, as mysql2 builds DATE values) or a string
const dstr = d => {
  if (!d) return '';
  if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const idList = rows => rows.map(r => r.id);

// Attach item lines (name, unit, qty, rate, value) to ledger rows of one type
async function attachItems(rows, sql) {
  if (!rows.length) return;
  const [items] = await db.query(sql, [idList(rows)]);
  const byDoc = {};
  items.forEach(it => {
    (byDoc[it.doc_id] = byDoc[it.doc_id] || []).push({
      name: it.item_name || '—', unit: it.unit || '',
      quantity: num(it.quantity), rate: num(it.rate),
      total: num(it.total_value) || num(it.taxable_value),
    });
  });
  rows.forEach(r => { r.items = byDoc[r.id] || []; });
}

// Common finishing: sort, running balance over ALL history, then apply date range.
// opening_balance of the returned statement = balance just before `from`.
function finishLedger(all, openingBase, from, to) {
  all.forEach((t, i) => { t._i = i; });
  all.sort((a, b) => (new Date(a.date) - new Date(b.date)) || (a._i - b._i));
  let balance = num(openingBase);
  let opening = balance;
  const out = [];
  let totalDebit = 0, totalCredit = 0;
  for (const t of all) {
    const debit = num(t.debit), credit = num(t.credit);
    balance += debit - credit;
    const d = dstr(t.date);
    if (from && d < from) { opening = balance; continue; }
    if (to && d > to) continue;
    totalDebit += debit; totalCredit += credit;
    out.push({ ...t, doc_date: t.date, debit, credit, balance: parseFloat(balance.toFixed(2)) });
  }
  // closing balance = running balance at the end of the selected range
  const closing = out.length ? out[out.length - 1].balance : parseFloat(opening.toFixed(2));
  return {
    transactions: out,
    opening_balance: parseFloat(opening.toFixed(2)),
    closing_balance: closing,
    total_debit: totalDebit, total_credit: totalCredit,
  };
}

// ── CUSTOMERS ─────────────────────────────────────────────

router.get('/customers', auth, async (req, res) => {
  try {
    const branch = req.query.branch_id || req.user.branch_id;
    const search = req.query.search ? `AND (c.name LIKE ? OR c.gst_number LIKE ? OR c.phone LIKE ?)` : '';
    const args   = [branch];
    if (req.query.search) { const s = `%${req.query.search}%`; args.push(s,s,s); }
    const [rows] = await db.query(`
      SELECT c.*, COALESCE(SUM(i.balance_due),0) as outstanding
      FROM customers c
      LEFT JOIN invoices i ON i.customer_id=c.id AND i.payment_status!='Paid' AND COALESCE(i.is_cancelled,0)=0
      WHERE c.branch_id=? AND c.is_active=1 ${search}
      GROUP BY c.id ORDER BY c.name`, args);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/customers/:id', auth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM customers WHERE id=?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/customers', auth, async (req, res) => {
  try {
    const d = req.body;
    const [r] = await db.query(`INSERT INTO customers SET ?`, [{
      branch_id: d.branch_id || req.user.branch_id,
      name: d.name, business_name: d.business_name, gst_number: d.gst_number,
      pan_number: d.pan_number, phone: d.phone, email: d.email,
      billing_address: d.billing_address, shipping_address: d.shipping_address,
      city: d.city, state: d.state, pincode: d.pincode,
      contact_name: d.contact_name || '',
      whatsapp: d.whatsapp || d.phone || '',
      product_capabilities: d.product_capabilities || '',
      opening_balance: d.opening_balance || 0,
      balance_type: d.balance_type || 'debit',
      payment_terms: d.payment_terms || '',
      credit_limit: d.credit_limit || 0, notes: d.notes,
    }]);
    res.json({ id: r.insertId, message: 'Customer created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /customers/bulk — insert up to 2000 customers in one request
router.post('/customers/bulk', auth, async (req, res) => {
  try {
    const { records, branch_id } = req.body;
    if (!Array.isArray(records) || records.length === 0)
      return res.status(400).json({ error: 'No records provided' });
    const bid = branch_id || req.user.branch_id;
    let inserted = 0, failed = 0, errors = [];
    for (const d of records) {
      try {
        await db.query(`INSERT INTO customers SET ?`, [{
          branch_id: bid,
          name: d.name || d.business_name || 'Unknown',
          business_name: d.business_name || '',
          gst_number: d.gst_number || '',
          pan_number: d.pan_number || '',
          phone: d.phone || '',
          email: d.email || '',
          billing_address: d.billing_address || '',
          shipping_address: d.shipping_address || '',
          city: d.city || '', state: d.state || '', pincode: d.pincode || '',
          contact_name: d.contact_name || '',
          whatsapp: d.whatsapp || d.phone || '',
          product_capabilities: d.product_capabilities || '',
          opening_balance: +d.opening_balance || 0,
          balance_type: d.balance_type || 'debit',
          payment_terms: d.payment_terms || '',
          credit_limit: +d.credit_limit || 0,
          notes: d.notes || '',
        }]);
        inserted++;
      } catch(e) { failed++; errors.push({ name: d.name, error: e.message }); }
    }
    res.json({ inserted, failed, errors });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /suppliers/bulk — insert up to 2000 suppliers in one request
router.post('/suppliers/bulk', auth, async (req, res) => {
  try {
    const { records, branch_id } = req.body;
    if (!Array.isArray(records) || records.length === 0)
      return res.status(400).json({ error: 'No records provided' });
    const bid = branch_id || req.user.branch_id;
    let inserted = 0, failed = 0, errors = [];
    for (const d of records) {
      try {
        await db.query(`INSERT INTO suppliers SET ?`, [{
          branch_id: bid,
          name: d.name || d.business_name || 'Unknown',
          business_name: d.business_name || '',
          supplier_type: d.supplier_type || 'Other',
          gst_registered: d.gst_registered?.toLowerCase()==='yes' ? 1 : 0,
          gst_number: d.gst_number || '',
          pan_number: d.pan_number || '',
          phone: d.phone || '',
          email: d.email || '',
          address: d.address || '',
          city: d.city || '', state: d.state || '',
          contact_name: d.contact_name || '',
          whatsapp: d.whatsapp || d.phone || '',
          product_capabilities: d.product_capabilities || '',
          opening_balance: +d.opening_balance || 0,
          balance_type: d.balance_type || 'credit',
          payment_terms: d.payment_terms || '',
          notes: d.notes || '',
        }]);
        inserted++;
      } catch(e) { failed++; errors.push({ name: d.name, error: e.message }); }
    }
    res.json({ inserted, failed, errors });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.put('/customers/:id', auth, async (req, res) => {
  try {
    const d = req.body;
    await db.query(`UPDATE customers SET name=?,business_name=?,gst_number=?,pan_number=?,phone=?,email=?,billing_address=?,shipping_address=?,city=?,state=?,pincode=?,payment_terms=?,credit_limit=?,notes=?,product_capabilities=?,whatsapp=?,contact_name=? WHERE id=?`,
      [d.name,d.business_name,d.gst_number||'',d.pan_number||'',d.phone,d.email||'',d.billing_address||'',d.shipping_address||'',d.city||'',d.state||'',d.pincode||'',d.payment_terms||'',d.credit_limit||0,d.notes||'',d.product_capabilities||'',d.whatsapp||d.phone||'',d.contact_name||'',req.params.id]);
    res.json({ message: 'Updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/customers/:id', auth, async (req, res) => {
  try {
    await db.query('UPDATE customers SET is_active=0 WHERE id=?', [req.params.id]);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Customer ledger — date-wise, with item details for invoices / credit notes
// Debit = invoice (customer owes), Credit = payment / credit note. Balance > 0 = customer owes us.
router.get('/customers/:id/ledger', auth, async (req, res) => {
  try {
    const { from, to } = req.query;
    const [customer] = await db.query('SELECT * FROM customers WHERE id=?', [req.params.id]);
    if (!customer.length) return res.status(404).json({ error: 'Not found' });

    const [invoices] = await db.query(`
      SELECT id, 'Invoice' as type, invoice_number as doc_no, invoice_date as date,
        total_amount as debit, 0 as credit, payment_status as status, po_reference as reference
      FROM invoices WHERE customer_id=? AND COALESCE(is_cancelled,0)=0`, [req.params.id]);
    const [payments] = await db.query(`
      SELECT p.id, 'Payment' as type, p.payment_number as doc_no,
        p.payment_date as date, 0 as debit, p.amount as credit, p.payment_mode as status,
        NULLIF(p.reference_number,'') as reference, i.invoice_number as against
      FROM payments p LEFT JOIN invoices i ON i.id=p.invoice_id
      WHERE p.party_type='customer' AND p.party_id=?`, [req.params.id]);
    const [cns] = await db.query(`
      SELECT id, 'Credit Note' as type, cn_number as doc_no, cn_date as date,
        0 as debit, total_amount as credit, status
      FROM credit_notes WHERE customer_id=?`, [req.params.id]);

    await attachItems(invoices, `
      SELECT ii.invoice_id as doc_id, COALESCE(m.name, ii.description) as item_name, m.unit,
        ii.quantity, ii.rate, ii.taxable_value, ii.total_value
      FROM invoice_items ii LEFT JOIN materials m ON m.id=ii.material_id
      WHERE ii.invoice_id IN (?) ORDER BY ii.id`);
    await attachItems(cns, `
      SELECT ci.cn_id as doc_id, m.name as item_name, m.unit,
        ci.quantity, ci.rate, ci.taxable_value, ci.total_value
      FROM credit_note_items ci LEFT JOIN materials m ON m.id=ci.material_id
      WHERE ci.cn_id IN (?) ORDER BY ci.id`);

    const result = finishLedger([...invoices, ...payments, ...cns], customer[0].opening_balance, from, to);
    res.json({ customer: customer[0], ledger: result.transactions, ...result });
  } catch (e) {
    console.error('Customer ledger error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── SUPPLIERS ─────────────────────────────────────────────

router.get('/suppliers', auth, async (req, res) => {
  try {
    const branch = req.query.branch_id || req.user.branch_id;
    const type   = req.query.type ? 'AND s.supplier_type=?' : '';
    const args   = [branch, ...(req.query.type ? [req.query.type] : [])];
    const [rows] = await db.query(`
      SELECT s.*,
        MAX(p.purchase_date) as last_receipt,
        DATEDIFF(CURDATE(), MAX(p.purchase_date)) as days_since_receipt,
        COALESCE(SUM(p.balance_due),0) as outstanding
      FROM suppliers s
      LEFT JOIN purchases p ON p.supplier_id=s.id
      WHERE s.branch_id=? AND s.is_active=1 ${type}
      GROUP BY s.id ORDER BY s.name`, args);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/suppliers/:id', auth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM suppliers WHERE id=?', [req.params.id]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/suppliers', auth, async (req, res) => {
  try {
    const d = req.body;
    const [r] = await db.query(`INSERT INTO suppliers SET ?`, [{
      branch_id: d.branch_id || req.user.branch_id,
      name: d.name, business_name: d.business_name,
      supplier_type: d.supplier_type || 'Other',
      gst_registered: d.gst_registered ? 1 : 0,
      gst_number: d.gst_number || '', pan_number: d.pan_number || '',
      phone: d.phone, whatsapp: d.whatsapp||d.phone||'',
      email: d.email || '',
      contact_name: d.contact_name||'',
      address: d.billing_address||d.address||'',
      billing_address: d.billing_address||d.address||'',
      shipping_address: d.shipping_address||'',
      product_capabilities: d.product_capabilities||'',
      city: d.city||'', state: d.state||'', pincode: d.pincode||'',
      opening_balance: d.opening_balance || 0,
      payment_terms: d.payment_terms || '',
      bank_name: d.bank_name||'', bank_account: d.bank_account||'',
      ifsc_code: d.ifsc_code||'', bank_branch: d.bank_branch||'',
      notes: d.notes||'',
    }]);
    res.json({ id: r.insertId, message: 'Supplier created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/suppliers/:id', auth, async (req, res) => {
  try {
    const d = req.body;
    await db.query(`UPDATE suppliers SET name=?,business_name=?,supplier_type=?,gst_registered=?,gst_number=?,phone=?,whatsapp=?,email=?,contact_name=?,address=?,billing_address=?,shipping_address=?,city=?,state=?,pincode=?,payment_terms=?,bank_name=?,bank_account=?,ifsc_code=?,bank_branch=?,notes=?,product_capabilities=? WHERE id=?`,
      [d.name,d.business_name,d.supplier_type||'Other',d.gst_registered?1:0,d.gst_number||'',d.phone,d.whatsapp||d.phone||'',d.email||'',d.contact_name||'',d.billing_address||d.address||'',d.billing_address||d.address||'',d.shipping_address||'',d.city||'',d.state||'',d.pincode||'',d.payment_terms||'',d.bank_name||'',d.bank_account||'',d.ifsc_code||'',d.bank_branch||'',d.notes||'',d.product_capabilities||'',req.params.id]);
    res.json({ message: 'Updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Supplier ledger — date-wise, with item details for purchases / debit notes
// Debit column holds purchases (we owe), Credit holds payments / advances / debit notes.
// Balance > 0 = we owe the supplier (payable).
router.get('/suppliers/:id/ledger', auth, async (req, res) => {
  try {
    const { from, to } = req.query;
    const [supplier] = await db.query('SELECT * FROM suppliers WHERE id=?', [req.params.id]);
    if (!supplier.length) return res.status(404).json({ error: 'Not found' });

    const [purchasesRaw] = await db.query('SELECT * FROM purchases WHERE supplier_id=?', [req.params.id]);
    const purchases = purchasesRaw.map(p => ({
      id: p.id, type: 'Purchase', doc_no: p.purchase_number, date: p.purchase_date,
      supplier_invoice_no: p.supplier_invoice_no || '', reference: p.supplier_invoice_no || null,
      debit: p.total_amount, credit: 0, balance_due: p.balance_due, payment_status: p.payment_status,
    }));
    const [payments] = await db.query(`
      SELECT p.id, 'Payment' as type, p.payment_number as doc_no,
        p.payment_date as date, 0 as debit, p.amount as credit, 0 as balance_due, p.payment_mode as payment_status,
        NULLIF(p.reference_number,'') as reference, pu.purchase_number as against
      FROM payments p LEFT JOIN purchases pu ON pu.id=p.purchase_id
      WHERE p.party_id=? AND p.party_type='supplier'`, [req.params.id]);
    const [advances] = await db.query(`
      SELECT id, 'Advance' as type, CONCAT('ADV-', id) as doc_no, NULLIF(reference_number,'') as reference,
        advance_date as date, 0 as debit, amount as credit, balance_amount as balance_due, payment_mode as payment_status
      FROM supplier_advances WHERE supplier_id=?`, [req.params.id]);
    const [debits] = await db.query(`
      SELECT id, 'Debit Note' as type, dn_number as doc_no, dn_date as date,
        0 as debit, 0 as credit, total_amount as dn_amount, 0 as balance_due, status as payment_status
      FROM debit_notes WHERE supplier_id=?`, [req.params.id]);
    debits.forEach(d => { d.credit = d.dn_amount; });

    await attachItems(purchases, `
      SELECT pi.purchase_id as doc_id, m.name as item_name, m.unit,
        pi.quantity, pi.rate, pi.taxable_value, pi.total_value
      FROM purchase_items pi LEFT JOIN materials m ON m.id=pi.material_id
      WHERE pi.purchase_id IN (?) ORDER BY pi.id`);
    await attachItems(debits, `
      SELECT di.dn_id as doc_id, m.name as item_name, m.unit,
        di.quantity, di.rate, di.taxable_value, di.total_value
      FROM debit_note_items di LEFT JOIN materials m ON m.id=di.material_id
      WHERE di.dn_id IN (?) ORDER BY di.id`);

    const result = finishLedger([...purchases, ...payments, ...advances, ...debits], supplier[0].opening_balance, from, to);
    res.json({ supplier: supplier[0], ledger: result.transactions, ...result });
  } catch (e) {
    console.error('Supplier ledger error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
