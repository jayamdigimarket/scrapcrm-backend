const router  = require('express').Router();
const auth    = require('../middleware/auth');
const db      = require('../config/db');
const { nextDocNumber, amountToWords } = require('../config/docNumber');

// ── INVOICES ──────────────────────────────────────────────

router.get('/invoices', auth, async (req, res) => {
  try {
    const branch = req.query.branch_id || req.user.branch_id;
    const { from, to, status, customer_id } = req.query;
    let where = 'WHERE i.branch_id=?';
    const args = [branch];
    if (from)        { where += ' AND i.invoice_date>=?'; args.push(from); }
    if (to)          { where += ' AND i.invoice_date<=?'; args.push(to); }
    if (status)      { where += ' AND i.payment_status=?'; args.push(status); }
    if (customer_id) { where += ' AND i.customer_id=?'; args.push(customer_id); }
    const [rows] = await db.query(`
      SELECT i.*, c.name as customer_name, c.gst_number as customer_gst, c.state as customer_state,
        (SELECT COUNT(*) FROM credit_notes cn WHERE cn.invoice_id=i.id) as cn_count,
        (SELECT COALESCE(SUM(cn.total_amount),0) FROM credit_notes cn WHERE cn.invoice_id=i.id AND cn.status='Applied') as cn_total,
        (SELECT GROUP_CONCAT(cn.cn_number ORDER BY cn.cn_date SEPARATOR ', ') FROM credit_notes cn WHERE cn.invoice_id=i.id) as cn_numbers
      FROM invoices i JOIN customers c ON c.id=i.customer_id
      ${where} ORDER BY i.invoice_date DESC, i.id DESC`, args);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET single invoice with items — for print
router.get('/invoices/:id', auth, async (req, res) => {
  try {
    const [inv] = await db.query(`
      SELECT i.*, c.name as customer_name, c.business_name,
        c.gst_number, c.billing_address, c.shipping_address,
        c.state, c.city, c.pincode, c.phone
      FROM invoices i JOIN customers c ON c.id=i.customer_id
      WHERE i.id=?`, [req.params.id]);
    if (!inv.length) return res.status(404).json({ error: 'Not found' });

    const [items] = await db.query(`
      SELECT ii.*, m.name as material_name, m.unit
      FROM invoice_items ii
      LEFT JOIN materials m ON m.id=ii.material_id
      WHERE ii.invoice_id=?`, [req.params.id]);

    const [payments] = await db.query(
      'SELECT * FROM payments WHERE invoice_id=? ORDER BY payment_date', [req.params.id]);
    const [cns] = await db.query(
      `SELECT cn.*, c.name as customer_name
       FROM credit_notes cn
       LEFT JOIN customers c ON c.id=cn.customer_id
       WHERE cn.invoice_id=? ORDER BY cn.cn_date`, [req.params.id]);

    res.json({ ...inv[0], items, payments, credit_notes: cns });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/invoices', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const d      = req.body;
    const branch = d.branch_id || req.user.branch_id;
    const invNo  = await nextDocNumber(branch, 'INV');

    let subtotal=0, cgst=0, sgst=0, igst=0;
    d.items.forEach(item => {
      subtotal += +item.taxable_value || 0;
      cgst     += +item.cgst_amount  || 0;
      sgst     += +item.sgst_amount  || 0;
      igst     += +item.igst_amount  || 0;
    });
    const total = subtotal + cgst + sgst + igst;
    // Extract numeric days from text payment_terms (e.g. "7 days from invoice" -> 7)
    const ptText = String(d.payment_terms || '30');
    const ptDays = parseInt(ptText.match(/\d+/)?.[0] || '30');
    const dueDate = new Date(d.invoice_date);
    dueDate.setDate(dueDate.getDate() + ptDays);

    const [r] = await conn.query(`INSERT INTO invoices SET ?`, [{
      branch_id: branch, invoice_number: invNo,
      invoice_date: d.invoice_date, customer_id: d.customer_id,
      bill_to_address: d.bill_to_address, ship_to_address: d.ship_to_address,
      po_reference: d.po_reference || d.cust_po_no || null, po_date: d.po_date || d.cust_po_date || null,
      vehicle_number: d.vehicle_number,
      driver_name: d.driver_name || null, driver_mobile: d.driver_mobile || null,
      incoterms: d.incoterms || 'FOB Road',
      subtotal, cgst_amount: cgst, sgst_amount: sgst, igst_amount: igst,
      total_amount: total, amount_in_words: amountToWords(total),
      balance_due: total, payment_status: 'Unpaid',
      payment_terms: ptText, due_date: dueDate,
      notes: d.notes, created_by: req.user.id,
    }]);

    for (const item of d.items) {
      if (!item.material_id) continue;
      await conn.query('INSERT INTO invoice_items SET ?', [{
        invoice_id: r.insertId, material_id: item.material_id,
        description: item.description, hsn_code: item.hsn_code,
        quantity: item.quantity, rate: item.rate,
        taxable_value: item.taxable_value,
        cgst_rate: item.cgst_rate||0, cgst_amount: item.cgst_amount||0,
        sgst_rate: item.sgst_rate||0, sgst_amount: item.sgst_amount||0,
        igst_rate: item.igst_rate||0, igst_amount: item.igst_amount||0,
        total_value: item.total_value,
      }]);
      const [mat] = await conn.query(
        'SELECT current_stock FROM materials WHERE id=?', [item.material_id]);
      const newStock = (parseFloat(mat[0]?.current_stock) || 0) - parseFloat(item.quantity);
      await conn.query(
        'UPDATE materials SET current_stock=? WHERE id=?', [newStock, item.material_id]);
      await conn.query('INSERT INTO stock_movements SET ?', [{
        branch_id: branch, material_id: item.material_id,
        movement_type: 'Sale', reference_type: 'invoice', reference_id: r.insertId,
        quantity: -item.quantity, rate: item.rate, value: item.total_value,
        balance_after: newStock, movement_date: d.invoice_date,
      }]);
    }

    await conn.commit();
    res.json({ id: r.insertId, invoice_number: invNo, message: 'Invoice created' });
  } catch (e) {
    await conn.rollback();
    console.error('Invoice error:', e.message);
    res.status(500).json({ error: e.message });
  } finally { conn.release(); }
});

// FULL EDIT of an invoice: header, customer, addresses, every line item.
// Reverses the old stock deduction, applies the new one, recalculates totals and
// keeps payments / credit notes already recorded against the invoice.
router.put('/invoices/:id', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const d = req.body;
    const id = req.params.id;

    const [[old]] = await conn.query('SELECT * FROM invoices WHERE id=?', [id]);
    if (!old) throw new Error('Invoice not found');
    const branch = old.branch_id;

    // Header-only update (older screens send just a few fields and no items)
    if (!Array.isArray(d.items)) {
      await conn.query(
        `UPDATE invoices SET invoice_date=?,po_reference=?,vehicle_number=?,notes=? WHERE id=?`,
        [d.invoice_date || old.invoice_date, d.po_reference ?? old.po_reference,
         d.vehicle_number ?? old.vehicle_number, d.notes ?? old.notes, id]);
      await conn.commit();
      return res.json({ message: 'Updated' });
    }

    const items = d.items.filter(i => i.material_id);
    if (!items.length) throw new Error('Add at least one item');

    // 1. Reverse old stock
    const [oldItems] = await conn.query('SELECT * FROM invoice_items WHERE invoice_id=?', [id]);
    for (const it of oldItems) {
      await conn.query('UPDATE materials SET current_stock=current_stock+? WHERE id=?',
        [parseFloat(it.quantity) || 0, it.material_id]);
    }
    await conn.query("DELETE FROM stock_movements WHERE reference_type='invoice' AND reference_id=?", [id]);
    await conn.query('DELETE FROM invoice_items WHERE invoice_id=?', [id]);

    // 2. New totals
    let subtotal=0, cgst=0, sgst=0, igst=0;
    items.forEach(item => {
      subtotal += +item.taxable_value || 0;
      cgst     += +item.cgst_amount  || 0;
      sgst     += +item.sgst_amount  || 0;
      igst     += +item.igst_amount  || 0;
    });
    const total = subtotal + cgst + sgst + igst;

    // 3. Payments and credit notes already applied stay in force
    const [[paid]] = await conn.query(
      'SELECT COALESCE(SUM(amount),0) as v FROM payments WHERE invoice_id=?', [id]);
    const [[cnApplied]] = await conn.query(
      "SELECT COALESCE(SUM(applied_amount),0) as v FROM credit_notes WHERE invoice_id=? AND status='Applied'", [id]);
    const amountPaid = parseFloat(paid.v) || 0;
    const settled = amountPaid + (parseFloat(cnApplied.v) || 0);
    const balance = Math.max(0, parseFloat((total - settled).toFixed(2)));
    const payStatus = balance <= 0 ? 'Paid' : (settled > 0 ? 'Partial' : 'Unpaid');

    const invoiceDate = d.invoice_date || old.invoice_date;
    const ptText = String(d.payment_terms || old.payment_terms || '30');
    const ptDays = /immediate|cod|cash/i.test(ptText) ? 0 : parseInt(ptText.match(/\d+/)?.[0] || '30');
    const dueDate = new Date(invoiceDate);
    dueDate.setDate(dueDate.getDate() + ptDays);

    await conn.query('UPDATE invoices SET ? WHERE id=?', [{
      invoice_date: invoiceDate,
      customer_id: d.customer_id || old.customer_id,
      bill_to_address: d.bill_to_address ?? old.bill_to_address,
      ship_to_address: d.ship_to_address ?? old.ship_to_address,
      po_reference: d.po_reference || d.cust_po_no || null,
      po_date: d.po_date || d.cust_po_date || null,
      vehicle_number: d.vehicle_number ?? old.vehicle_number,
      driver_name: d.driver_name ?? old.driver_name,
      driver_mobile: d.driver_mobile ?? old.driver_mobile,
      incoterms: d.incoterms || old.incoterms || 'FOB Road',
      subtotal, cgst_amount: cgst, sgst_amount: sgst, igst_amount: igst,
      total_amount: total, amount_in_words: amountToWords(total),
      amount_paid: amountPaid, balance_due: balance, payment_status: payStatus,
      payment_terms: ptText, due_date: dueDate,
      notes: d.notes ?? old.notes,
    }, id]);

    // 4. New items + stock deduction
    for (const item of items) {
      await conn.query('INSERT INTO invoice_items SET ?', [{
        invoice_id: id, material_id: item.material_id,
        description: item.description, hsn_code: item.hsn_code,
        quantity: item.quantity, rate: item.rate,
        taxable_value: item.taxable_value,
        cgst_rate: item.cgst_rate||0, cgst_amount: item.cgst_amount||0,
        sgst_rate: item.sgst_rate||0, sgst_amount: item.sgst_amount||0,
        igst_rate: item.igst_rate||0, igst_amount: item.igst_amount||0,
        total_value: item.total_value,
      }]);
      const [mat] = await conn.query('SELECT current_stock FROM materials WHERE id=?', [item.material_id]);
      const newStock = (parseFloat(mat[0]?.current_stock) || 0) - parseFloat(item.quantity);
      await conn.query('UPDATE materials SET current_stock=? WHERE id=?', [newStock, item.material_id]);
      await conn.query('INSERT INTO stock_movements SET ?', [{
        branch_id: branch, material_id: item.material_id,
        movement_type: 'Sale', reference_type: 'invoice', reference_id: id,
        quantity: -item.quantity, rate: item.rate, value: item.total_value,
        balance_after: newStock, movement_date: invoiceDate,
      }]);
    }

    await conn.commit();
    res.json({ id: +id, invoice_number: old.invoice_number, total_amount: total, balance_due: balance, message: 'Invoice updated' });
  } catch (e) {
    await conn.rollback();
    console.error('Invoice edit error:', e.message);
    res.status(500).json({ error: e.message });
  } finally { conn.release(); }
});

// CANCEL an invoice: stock goes back automatically, invoice is kept (number stays used)
// but excluded from sales, GST, receivables, ledger and profit.
router.post('/invoices/:id/cancel', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const id = req.params.id;
    const [[inv]] = await conn.query('SELECT * FROM invoices WHERE id=? FOR UPDATE', [id]);
    if (!inv) throw new Error('Invoice not found');
    if (+inv.is_cancelled) throw new Error('Invoice is already cancelled');
    const [[pay]] = await conn.query('SELECT COUNT(*) n FROM payments WHERE invoice_id=?', [id]);
    if (pay.n > 0) throw new Error('Payments are recorded against this invoice. Delete/reverse the payment first, then cancel.');
    const [[cn]] = await conn.query("SELECT COUNT(*) n FROM credit_notes WHERE invoice_id=? AND status='Applied'", [id]).catch(() => [[{ n: 0 }]]);
    if (cn.n > 0) throw new Error('A credit note is applied to this invoice. Cancel the credit note first.');

    const [items] = await conn.query('SELECT * FROM invoice_items WHERE invoice_id=?', [id]);
    for (const it of items) {
      const qty = parseFloat(it.quantity) || 0;
      await conn.query('UPDATE materials SET current_stock=current_stock+? WHERE id=?', [qty, it.material_id]);
      const [[mat]] = await conn.query('SELECT current_stock FROM materials WHERE id=?', [it.material_id]);
      await conn.query('INSERT INTO stock_movements SET ?', [{
        branch_id: inv.branch_id, material_id: it.material_id,
        movement_type: 'Invoice Cancelled', reference_type: 'invoice_cancel', reference_id: id,
        quantity: qty, rate: it.rate, value: it.total_value || 0,
        balance_after: mat.current_stock, movement_date: new Date(),
      }]).catch(async () => {
        // movement_type may be an ENUM in older databases - retry with a plain type
        await conn.query('INSERT INTO stock_movements SET ?', [{
          branch_id: inv.branch_id, material_id: it.material_id,
          movement_type: 'Return', reference_type: 'invoice_cancel', reference_id: id,
          quantity: qty, rate: it.rate, value: it.total_value || 0,
          balance_after: mat.current_stock, movement_date: new Date(),
        }]);
      });
    }
    await conn.query(
      'UPDATE invoices SET is_cancelled=1, cancelled_at=NOW(), cancel_reason=?, balance_due=0 WHERE id=?',
      [req.body?.reason || null, id]);
    await conn.commit();
    res.json({ message: 'Invoice cancelled and stock restored' });
  } catch (e) { await conn.rollback(); res.status(500).json({ error: e.message }); }
  finally { conn.release(); }
});

router.delete('/invoices/:id', auth, async (req, res) => {
  try {
    await db.query('DELETE FROM invoices WHERE id=?', [req.params.id]);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PURCHASES ─────────────────────────────────────────────

router.get('/purchases', auth, async (req, res) => {
  try {
    const branch = req.query.branch_id || req.user.branch_id;
    const [rows] = await db.query(`
      SELECT p.*, s.name as supplier_name, s.gst_registered, s.supplier_type,
        s.phone as supplier_phone, s.gst_number as supplier_gst,
        COALESCE((SELECT SUM(dn.total_amount) FROM debit_notes dn WHERE dn.purchase_id=p.id AND dn.status='Applied'),0) as dn_total,
        COALESCE((SELECT SUM(pay.amount) FROM payments pay WHERE pay.purchase_id=p.id),0) as amount_paid_actual
      FROM purchases p JOIN suppliers s ON s.id=p.supplier_id
      WHERE p.branch_id=? ORDER BY p.purchase_date DESC`, [branch]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/purchases/:id', auth, async (req, res) => {
  try {
    const [pur] = await db.query(`
      SELECT p.*, s.name as supplier_name, s.gst_number as supplier_gst,
        s.gst_registered, s.address as supplier_address
      FROM purchases p JOIN suppliers s ON s.id=p.supplier_id
      WHERE p.id=?`, [req.params.id]);
    if (!pur.length) return res.status(404).json({ error: 'Not found' });
    const [items] = await db.query(`
      SELECT pi.*, m.name as material_name, m.unit
      FROM purchase_items pi JOIN materials m ON m.id=pi.material_id
      WHERE pi.purchase_id=?`, [req.params.id]);
    res.json({ ...pur[0], items });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/purchases', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const d = req.body;
    const branch = d.branch_id || req.user.branch_id;

    const [supplier] = await conn.query('SELECT * FROM suppliers WHERE id=?', [d.supplier_id]);
    if (!supplier.length) throw new Error('Supplier not found');
    const isGST = supplier[0].gst_registered;

    const purNo = await nextDocNumber(branch, 'PUR');
    let subtotal=0, cgst=0, sgst=0, igst=0;
    d.items.forEach(item => {
      subtotal += +item.taxable_value || 0;
      cgst     += +item.cgst_amount  || 0;
      sgst     += +item.sgst_amount  || 0;
      igst     += +item.igst_amount  || 0;
    });
    const total = subtotal + cgst + sgst + igst;
    const ptText = String(d.payment_terms || '30 days');
    const ptDays = /immediate|cod|cash/i.test(ptText) ? 0 : parseInt(ptText.match(/\d+/)?.[0] || '30');
    const dueDate = new Date(d.purchase_date);
    dueDate.setDate(dueDate.getDate() + ptDays);

    const [r] = await conn.query('INSERT INTO purchases SET ?', [{
      branch_id: branch, purchase_number: purNo,
      purchase_date: d.purchase_date, supplier_id: d.supplier_id,
      supplier_invoice_no: d.supplier_invoice_no || null,
      vehicle_number: d.vehicle_number, driver_name: d.driver_name,
      subtotal, cgst_amount: cgst, sgst_amount: sgst, igst_amount: igst,
      total_amount: total, balance_due: total, payment_status: 'Unpaid',
      payment_terms: ptText, due_date: dueDate,
      notes: d.notes, created_by: req.user.id,
    }]);

    for (const item of d.items) {
      if (!item.material_id) continue;
      await conn.query('INSERT INTO purchase_items SET ?', [{
        purchase_id: r.insertId, material_id: item.material_id,
        hsn_code: item.hsn_code, quantity: item.quantity, rate: item.rate,
        taxable_value: item.taxable_value,
        cgst_rate:   isGST ? item.cgst_rate||0   : 0,
        cgst_amount: isGST ? item.cgst_amount||0  : 0,
        sgst_rate:   isGST ? item.sgst_rate||0   : 0,
        sgst_amount: isGST ? item.sgst_amount||0  : 0,
        igst_rate:   isGST ? item.igst_rate||0   : 0,
        igst_amount: isGST ? item.igst_amount||0  : 0,
        total_value: item.total_value,
      }]);
      const [mat] = await conn.query(
        'SELECT current_stock FROM materials WHERE id=?', [item.material_id]);
      const newStock = (parseFloat(mat[0]?.current_stock)||0) + parseFloat(item.quantity);
      await conn.query(
        'UPDATE materials SET current_stock=? WHERE id=?', [newStock, item.material_id]);
      await conn.query('INSERT INTO stock_movements SET ?', [{
        branch_id: branch, material_id: item.material_id,
        movement_type: 'Purchase', reference_type: 'purchase', reference_id: r.insertId,
        quantity: item.quantity, rate: item.rate, value: item.total_value,
        balance_after: newStock, movement_date: d.purchase_date,
      }]);
    }

    // Auto-create backdated PO for Non-GST supplier
    let autoPoId = null;
    if (!isGST) {
      // Use the same serial as the purchase number (e.g. PUR/003 -> PO/003)
      const m = purNo.match(/\/(\d+)\/([^/]+)$/);
      let poNo = null;
      if (m) {
        const [[ds]] = await conn.query(
          "SELECT prefix FROM doc_series WHERE branch_id=? AND doc_type='PO' AND financial_year=?",
          [branch, m[2]]);
        if (ds) {
          const candidate = `${ds.prefix}/${m[1]}/${m[2]}`;
          const [[clash]] = await conn.query('SELECT id FROM purchase_orders WHERE po_number=?', [candidate]);
          if (!clash) {
            poNo = candidate;
            await conn.query(
              "UPDATE doc_series SET last_number=GREATEST(last_number,?) WHERE branch_id=? AND doc_type='PO' AND financial_year=?",
              [parseInt(m[1], 10), branch, m[2]]);
          }
        }
      }
      if (!poNo) poNo = await nextDocNumber(branch, 'PO');
      const [po] = await conn.query('INSERT INTO purchase_orders SET ?', [{
        branch_id: branch, po_number: poNo, po_date: d.purchase_date,
        supplier_id: d.supplier_id, supplier_type: 'Non-GST',
        is_auto_generated: 1, linked_purchase_id: r.insertId,
        subtotal, cgst_amount: 0, sgst_amount: 0, igst_amount: 0,
        total_amount: subtotal, status: 'Received', created_by: req.user.id,
        payment_terms: ptText,
        incoterms: d.incoterms || 'FOR Destination',
        vehicle_number: d.vehicle_number || '',
        driver_name: d.driver_name || '',
      }]);
      for (const item of d.items) {
        if (!item.material_id) continue;
        await conn.query('INSERT INTO purchase_order_items SET ?', [{
          po_id: po.insertId, material_id: item.material_id,
          hsn_code: item.hsn_code, quantity: item.quantity, rate: item.rate,
          taxable_value: item.taxable_value, total_value: item.taxable_value,
        }]);
      }
      await conn.query('UPDATE purchases SET po_id=? WHERE id=?', [po.insertId, r.insertId]);
      autoPoId = po.insertId;
    }

    // ── Auto-deduct supplier advances ────────────────────────────────────────
    const purId = r.insertId;
    const [advRows] = await conn.query(
      `SELECT * FROM supplier_advances WHERE supplier_id=? AND branch_id=? AND balance_amount>0 ORDER BY advance_date ASC`,
      [d.supplier_id, branch]);

    let remainingBal = total || 0; // Use calculated total from items
    let totalAdvUsed = 0;

    for (const adv of advRows) {
      if (remainingBal <= 0) break;
      const useAmt = Math.min(parseFloat(adv.balance_amount), remainingBal);
      const newAdj = parseFloat(adv.adjusted_amount||0) + useAmt;
      const newBal = parseFloat(adv.balance_amount) - useAmt;
      await conn.query(
        `UPDATE supplier_advances SET adjusted_amount=?, balance_amount=?, status=?, purchase_id=? WHERE id=?`,
        [newAdj, newBal, newBal<=0?'Adjusted':'Partial', purId, adv.id]);
      remainingBal -= useAmt;
      totalAdvUsed += useAmt;
    }

    // Update purchase balance after advance deduction
    if (totalAdvUsed > 0) {
      await conn.query(
        `UPDATE purchases SET balance_due=?, amount_paid=?, payment_status=? WHERE id=?`,
        [remainingBal, totalAdvUsed, remainingBal<=0?'Paid':'Partial', purId]);
    }

    await conn.commit();
    res.json({
      id: purId, purchase_number: purNo,
      advance_used: totalAdvUsed,
      balance_due: remainingBal,
      auto_po_created: !isGST, auto_po_id: autoPoId,
      message: 'Purchase recorded' + (totalAdvUsed>0?` — Advance ₹${totalAdvUsed.toFixed(2)} auto-deducted`:''),
    });
  } catch (e) {
    await conn.rollback();
    console.error('Purchase error:', e.message);
    res.status(500).json({ error: e.message });
  } finally { conn.release(); }
});

// ── PURCHASE ORDERS ───────────────────────────────────────

router.get('/purchase-orders', auth, async (req, res) => {
  try {
    const branch = req.query.branch_id || req.user.branch_id;
    const [rows] = await db.query(`
      SELECT po.*, s.name as supplier_name, s.gst_registered, s.phone as supplier_phone
      FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id
      WHERE po.branch_id=? ORDER BY po.po_date DESC`, [branch]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET single PO with items — for print
router.get('/purchase-orders/:id', auth, async (req, res) => {
  try {
    const [pos] = await db.query(`
      SELECT po.*, s.name as supplier_name, s.business_name as supplier_business,
        s.gst_registered, s.gst_number, s.address, s.city, s.state, s.phone
      FROM purchase_orders po
      JOIN suppliers s ON s.id=po.supplier_id
      WHERE po.id=?`, [req.params.id]);
    if (!pos.length) return res.status(404).json({ error: 'PO not found' });

    const [items] = await db.query(`
      SELECT poi.*, m.name as material_name, m.hsn_code as mat_hsn
      FROM purchase_order_items poi
      LEFT JOIN materials m ON m.id=poi.material_id
      WHERE poi.po_id=?`, [req.params.id]);

    res.json({
      ...pos[0],
      items: items.map(it => ({
        ...it,
        material_name: it.material_name || '',
        hsn_code: it.hsn_code || it.mat_hsn || '',
      })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual PO creation
router.post('/purchase-orders', auth, async (req, res) => {
  try {
    const d = req.body;
    const branch = d.branch_id || req.user.branch_id;
    const poNo = await nextDocNumber(branch, 'PO');

    let subtotal=0, cgst=0, sgst=0, igst=0;
    (d.items||[]).forEach(i => {
      subtotal += +i.taxable_value || 0;
      cgst     += +i.cgst_amount  || 0;
      sgst     += +i.sgst_amount  || 0;
      igst     += +i.igst_amount  || 0;
    });
    const total = subtotal + cgst + sgst + igst;

    const [r] = await db.query('INSERT INTO purchase_orders SET ?', [{
      branch_id: branch, po_number: poNo, po_date: d.po_date,
      supplier_id: d.supplier_id,
      supplier_type: d.supplier_type || 'GST',
      subtotal, cgst_amount: cgst, sgst_amount: sgst, igst_amount: igst,
      total_amount: total,
      payment_terms: d.payment_terms || 7,
      incoterms: d.incoterms || 'FOB Road',
      terms_conditions: d.terms_conditions,
      notes: d.notes,
      status: d.status || 'Pending',
      is_auto_generated: 0,
      created_by: req.user.id,
    }]);

    for (const item of (d.items || [])) {
      if (!item.material_id) continue;
      await db.query('INSERT INTO purchase_order_items SET ?', [{
        po_id: r.insertId, material_id: item.material_id,
        hsn_code: item.hsn_code, quantity: item.quantity, rate: item.rate,
        taxable_value: item.taxable_value,
        cgst_rate: item.cgst_rate||0, cgst_amount: item.cgst_amount||0,
        sgst_rate: item.sgst_rate||0, sgst_amount: item.sgst_amount||0,
        igst_rate: item.igst_rate||0, igst_amount: item.igst_amount||0,
        total_value: item.total_value || item.taxable_value,
      }]);
    }

    res.json({ id: r.insertId, po_number: poNo, message: 'PO created' });
  } catch (e) {
    console.error('PO create error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Update PO — status, payment_terms, incoterms, delivery_date, notes
router.put('/purchase-orders/:id', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const d = req.body;
    const upd = {};
    ['status','payment_terms','incoterms','notes','terms_conditions','supplier_id','supplier_type'].forEach(k => {
      if (d[k] !== undefined) upd[k] = d[k];
    });
    if (d.delivery_date !== undefined) upd.delivery_date = d.delivery_date || null;
    if (d.po_date) upd.po_date = d.po_date;

    // FULL EDIT when an items array is sent: replace every line and recompute totals
    if (Array.isArray(d.items)) {
      let subtotal=0, cgst=0, sgst=0, igst=0;
      const lines = d.items.filter(i => i.material_id);
      if (!lines.length) throw new Error('At least one item is required');
      await conn.query('DELETE FROM purchase_order_items WHERE po_id=?', [req.params.id]);
      for (const item of lines) {
        subtotal += +item.taxable_value || 0; cgst += +item.cgst_amount || 0;
        sgst += +item.sgst_amount || 0;       igst += +item.igst_amount || 0;
        await conn.query('INSERT INTO purchase_order_items SET ?', [{
          po_id: req.params.id, material_id: item.material_id,
          hsn_code: item.hsn_code, quantity: item.quantity, rate: item.rate,
          taxable_value: item.taxable_value,
          cgst_rate: item.cgst_rate||0, cgst_amount: item.cgst_amount||0,
          sgst_rate: item.sgst_rate||0, sgst_amount: item.sgst_amount||0,
          igst_rate: item.igst_rate||0, igst_amount: item.igst_amount||0,
          total_value: item.total_value || item.taxable_value,
        }]);
      }
      Object.assign(upd, { subtotal, cgst_amount: cgst, sgst_amount: sgst, igst_amount: igst,
        total_amount: subtotal + cgst + sgst + igst });
    }
    if (!Object.keys(upd).length) { await conn.rollback(); return res.json({ message: 'Nothing to update' }); }
    await conn.query('UPDATE purchase_orders SET ? WHERE id=?', [upd, req.params.id]);
    await conn.commit();
    res.json({ message: 'PO updated!' });
  } catch (e) { await conn.rollback(); res.status(500).json({ error: e.message }); }
  finally { conn.release(); }
});

// DELETE /purchase-orders/:id  ← THIS WAS MISSING (caused "Route not found" alert)
router.delete('/purchase-orders/:id', auth, async (req, res) => {
  try {
    await db.query('DELETE FROM purchase_order_items WHERE po_id=?', [req.params.id]);
    await db.query('DELETE FROM purchase_orders WHERE id=?', [req.params.id]);
    res.json({ message: 'Purchase Order deleted' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PAYMENTS ─────────────────────────────────────────────

router.post('/payments', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const d = req.body;
    const branch = d.branch_id || req.user.branch_id;

    const payNo = await nextDocNumber(branch, 'REC');

    const [r] = await conn.query('INSERT INTO payments SET ?', [{
      branch_id: branch, payment_number: payNo,
      payment_date: d.payment_date,
      party_type: d.party_type, party_id: d.party_id,
      payment_mode: d.payment_mode || 'Bank Transfer',
      amount: d.amount, reference_number: d.reference_number,
      bank_account_id: d.bank_account_id || null,
      invoice_id: d.invoice_id || null,
      purchase_id: d.purchase_id || null,
      razorpay_order_id: d.razorpay_order_id || null,
      notes: d.notes, created_by: req.user.id,
    }]);

    // Update invoice balance
    if (d.invoice_id) {
      const [inv] = await conn.query(
        'SELECT balance_due, amount_paid FROM invoices WHERE id=?', [d.invoice_id]);
      const newPaid = (parseFloat(inv[0].amount_paid) || 0) + parseFloat(d.amount);
      const newBal  = (parseFloat(inv[0].balance_due)  || 0) - parseFloat(d.amount);
      await conn.query(
        'UPDATE invoices SET amount_paid=?,balance_due=?,payment_status=? WHERE id=?',
        [newPaid, Math.max(0, newBal), newBal <= 0 ? 'Paid' : 'Partial', d.invoice_id]);
    }

    // Update purchase balance
    if (d.purchase_id) {
      const [pur] = await conn.query(
        'SELECT balance_due, amount_paid FROM purchases WHERE id=?', [d.purchase_id]);
      const newPaid = (parseFloat(pur[0].amount_paid) || 0) + parseFloat(d.amount);
      const newBal  = (parseFloat(pur[0].balance_due)  || 0) - parseFloat(d.amount);
      await conn.query(
        'UPDATE purchases SET amount_paid=?,balance_due=?,payment_status=? WHERE id=?',
        [newPaid, Math.max(0, newBal), newBal <= 0 ? 'Paid' : 'Partial', d.purchase_id]);
    }

    // Update bank balance
    if (d.bank_account_id) {
      const sign = d.party_type === 'customer' ? 1 : -1;
      await conn.query(
        'UPDATE bank_accounts SET current_balance=current_balance+(?) WHERE id=?',
        [sign * parseFloat(d.amount), d.bank_account_id]);
    }

    await conn.commit();
    res.json({ id: r.insertId, payment_number: payNo, message: 'Payment recorded' });
  } catch (e) {
    await conn.rollback();
    console.error('Payment error:', e.message);
    res.status(500).json({ error: e.message });
  } finally { conn.release(); }
});

// ── SUPPLIER ADVANCES ────────────────────────────────────────────────────────

router.get('/supplier-advances', auth, async (req, res) => {
  try {
    const branch = req.query.branch_id || req.user.branch_id;
    const [rows] = await db.query(`
      SELECT sa.*, s.name as supplier_name, s.phone
      FROM supplier_advances sa
      JOIN suppliers s ON s.id=sa.supplier_id
      WHERE sa.branch_id=? ORDER BY sa.advance_date DESC`, [branch]);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/supplier-advances', auth, async (req, res) => {
  try {
    const d = req.body;
    const branch = d.branch_id || req.user.branch_id;
    const [r] = await db.query('INSERT INTO supplier_advances SET ?', [{
      branch_id: branch,
      supplier_id: d.supplier_id,
      amount: d.amount,
      adjusted_amount: 0,
      balance_amount: d.amount,
      payment_mode: d.payment_mode || 'Cash',
      reference_number: d.reference_number || '',
      advance_date: d.advance_date,
      notes: d.notes || '',
      status: 'Pending',
      created_by: req.user.id,
    }]);
    res.json({ id: r.insertId, message: 'Advance recorded' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PUT /purchases/:id — update balance/status after payment
router.put('/purchases/:id', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const d = req.body;
    const id = req.params.id;
    const [[old]] = await conn.query('SELECT * FROM purchases WHERE id=?', [id]);
    if (!old) throw new Error('Purchase not found');
    const updates = {};
    if (d.balance_due   !== undefined) updates.balance_due   = d.balance_due;
    if (d.payment_status !== undefined) updates.payment_status = d.payment_status;
    if (d.amount_paid   !== undefined) updates.amount_paid   = d.amount_paid;
    if (d.purchase_date)                    updates.purchase_date = d.purchase_date;
    if (d.supplier_invoice_no !== undefined) updates.supplier_invoice_no = d.supplier_invoice_no || null;
    if (d.vehicle_number !== undefined)     updates.vehicle_number = d.vehicle_number || '';
    if (d.driver_name    !== undefined)     updates.driver_name    = d.driver_name || '';
    if (d.payment_terms  !== undefined)     updates.payment_terms  = d.payment_terms || '';
    if (d.notes          !== undefined)     updates.notes          = d.notes || '';

    // FULL EDIT: supplier + every item line (stock, totals, balance and linked auto-PO are redone)
    if (Array.isArray(d.items)) {
      const branch = old.branch_id;
      const supplierId = d.supplier_id || old.supplier_id;
      const [[sup]] = await conn.query('SELECT * FROM suppliers WHERE id=?', [supplierId]);
      if (!sup) throw new Error('Supplier not found');
      const isGST = sup.gst_registered;
      const date = d.purchase_date || old.purchase_date;

      // 1. reverse old stock
      const [oldItems] = await conn.query('SELECT * FROM purchase_items WHERE purchase_id=?', [id]);
      for (const it of oldItems)
        await conn.query('UPDATE materials SET current_stock=current_stock-? WHERE id=?', [it.quantity, it.material_id]);
      await conn.query("DELETE FROM stock_movements WHERE reference_type='purchase' AND reference_id=?", [id]);
      await conn.query('DELETE FROM purchase_items WHERE purchase_id=?', [id]);

      // 2. insert new lines and add stock
      let subtotal=0, cgst=0, sgst=0, igst=0;
      const lines = d.items.filter(i => i.material_id);
      if (!lines.length) throw new Error('At least one item is required');
      for (const item of lines) {
        subtotal += +item.taxable_value || 0; cgst += +item.cgst_amount || 0;
        sgst += +item.sgst_amount || 0;       igst += +item.igst_amount || 0;
        await conn.query('INSERT INTO purchase_items SET ?', [{
          purchase_id: id, material_id: item.material_id,
          hsn_code: item.hsn_code, quantity: item.quantity, rate: item.rate,
          taxable_value: item.taxable_value,
          cgst_rate:   isGST ? item.cgst_rate||0  : 0, cgst_amount: isGST ? item.cgst_amount||0 : 0,
          sgst_rate:   isGST ? item.sgst_rate||0  : 0, sgst_amount: isGST ? item.sgst_amount||0 : 0,
          igst_rate:   isGST ? item.igst_rate||0  : 0, igst_amount: isGST ? item.igst_amount||0 : 0,
          total_value: item.total_value,
        }]);
        await conn.query('UPDATE materials SET current_stock=current_stock+? WHERE id=?', [item.quantity, item.material_id]);
        const [[mat]] = await conn.query('SELECT current_stock FROM materials WHERE id=?', [item.material_id]);
        await conn.query('INSERT INTO stock_movements SET ?', [{
          branch_id: branch, material_id: item.material_id,
          movement_type: 'Purchase', reference_type: 'purchase', reference_id: id,
          quantity: item.quantity, rate: item.rate, value: item.total_value,
          balance_after: mat.current_stock, movement_date: date,
        }]);
      }

      // 3. totals, balance (payments/advances already made are kept), due date
      const total = subtotal + cgst + sgst + igst;
      const paid = parseFloat(old.amount_paid) || 0;
      const balance = Math.max(0, total - paid);
      const ptText = String(updates.payment_terms !== undefined ? updates.payment_terms : (old.payment_terms || '30 days'));
      const ptDays = /immediate|cod|cash/i.test(ptText) ? 0 : parseInt(ptText.match(/\d+/)?.[0] || '30');
      const due = new Date(date); due.setDate(due.getDate() + ptDays);
      Object.assign(updates, {
        supplier_id: supplierId, subtotal, cgst_amount: cgst, sgst_amount: sgst, igst_amount: igst,
        total_amount: total, balance_due: balance, due_date: due,
        payment_status: balance <= 0 ? 'Paid' : (paid > 0 ? 'Partial' : 'Unpaid'),
      });

      // 4. keep the auto-generated PO (non-GST supplier) in step
      if (old.po_id) {
        await conn.query('UPDATE purchase_orders SET ? WHERE id=?', [{
          supplier_id: supplierId, po_date: date, subtotal, total_amount: subtotal,
          vehicle_number: updates.vehicle_number !== undefined ? updates.vehicle_number : old.vehicle_number,
          driver_name: updates.driver_name !== undefined ? updates.driver_name : old.driver_name,
          payment_terms: ptText,
        }, old.po_id]);
        await conn.query('DELETE FROM purchase_order_items WHERE po_id=?', [old.po_id]);
        for (const item of lines)
          await conn.query('INSERT INTO purchase_order_items SET ?', [{
            po_id: old.po_id, material_id: item.material_id, hsn_code: item.hsn_code,
            quantity: item.quantity, rate: item.rate,
            taxable_value: item.taxable_value, total_value: item.taxable_value,
          }]);
      }
    }
    if (Object.keys(updates).length > 0)
      await conn.query('UPDATE purchases SET ? WHERE id=?', [updates, id]);
    await conn.commit();
    res.json({ message: 'Purchase updated' });
  } catch(e) { await conn.rollback(); res.status(500).json({ error: e.message }); }
  finally { conn.release(); }
});

// ── GRN (GOODS RECEIVED NOTE) ─────────────────────────────────────────────────

router.post('/grn', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const d = req.body;
    const branch = d.branch_id || req.user.branch_id;

    // Get purchase details
    const [pur] = await conn.query('SELECT * FROM purchases WHERE id=?', [d.purchase_id]);
    if (!pur.length) throw new Error('Purchase not found');

    // Save GRN header
    const [r] = await conn.query('INSERT INTO grn_records SET ?', [{
      branch_id:       branch,
      purchase_id:     d.purchase_id,
      supplier_id:     pur[0].supplier_id,
      received_date:   d.received_date,
      vehicle_number:  d.vehicle_number || '',
      received_by:     d.received_by || '',
      remarks:         d.remarks || '',
      status:          'Received',
      created_by:      req.user.id,
    }]);

    const grnId = r.insertId;

    // Process each item - update stock
    for (const item of (d.items || [])) {
      if (!item.material_id || !item.received_qty) continue;

      // Save GRN item
      await conn.query('INSERT INTO grn_items SET ?', [{
        grn_id:       grnId,
        material_id:  item.material_id,
        po_qty:       item.quantity || 0,
        received_qty: item.received_qty,
        remarks:      item.remarks || '',
      }]);

      // Update material stock
      const [mat] = await conn.query('SELECT current_stock FROM materials WHERE id=?', [item.material_id]);
      if (mat.length) {
        const newStock = parseFloat(mat[0].current_stock || 0) + parseFloat(item.received_qty || 0);
        await conn.query('UPDATE materials SET current_stock=? WHERE id=?', [newStock, item.material_id]);

        // Add stock movement
        await conn.query('INSERT INTO stock_movements SET ?', [{
          branch_id:       branch,
          material_id:     item.material_id,
          movement_type:   'Purchase',
          reference_type:  'grn',
          reference_id:    grnId,
          quantity:        item.received_qty,
          rate:            item.rate || 0,
          value:           (item.received_qty * (item.rate || 0)),
          balance_after:   newStock,
          movement_date:   d.received_date,
          notes:           'GRN #' + grnId,
        }]);
      }
    }

    // Mark purchase as received
    await conn.query('UPDATE purchases SET status=? WHERE id=?', ['Received', d.purchase_id]);

    await conn.commit();
    res.json({ id: grnId, message: 'GRN saved and stock updated' });
  } catch(e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});

// ── WHATSAPP REMINDER (stub) ──────────────────────────────────────────────────
router.post('/whatsapp/reminder/:id', auth, async (req, res) => {
  try {
    // Support both invoice_id and customer_id
    const id = req.params.id;
    const [pending] = await db.query(`
      SELECT i.invoice_number, i.balance_due, c.name as customer_name, c.phone, c.whatsapp
      FROM invoices i JOIN customers c ON c.id=i.customer_id
      WHERE (i.id=? OR i.customer_id=?) AND i.balance_due>0`, [id, id]);
    if (!pending.length) return res.json({ success: false, message: 'No pending invoices' });
    const total = pending.reduce((s,i)=>s+(parseFloat(i.balance_due)||0), 0);
    const invNos = pending.map(i=>i.invoice_number).join(', ');
    const cust = pending[0];
    const phone = (cust.whatsapp||cust.phone||'').replace(/\D/g,'');
    const num = phone.startsWith('91') ? phone : '91'+phone;
    const msg = `Dear ${cust.customer_name},

This is a reminder for pending payment:

Invoices: ${invNos}
Total Outstanding: ₹${total.toFixed(2)}

Kindly arrange payment at the earliest.

— MVR POLYPLAST
Ph: 6305064899`;
    res.json({ success: true, phone: num, outstanding: total, message: msg, whatsapp_url: `https://wa.me/${num}?text=${encodeURIComponent(msg)}` });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── CUSTOMER ADVANCES ─────────────────────────────────────────────────────────

router.get('/customer-advances', auth, async (req, res) => {
  try {
    const branch = req.query.branch_id || req.user.branch_id;
    const [rows] = await db.query(`
      SELECT ca.*, c.name as customer_name, c.phone
      FROM customer_advances ca
      JOIN customers c ON c.id=ca.customer_id
      WHERE ca.branch_id=? ORDER BY ca.advance_date DESC`, [branch]);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/customer-advances', auth, async (req, res) => {
  try {
    const d = req.body;
    const branch = d.branch_id || req.user.branch_id;
    const [r] = await db.query('INSERT INTO customer_advances SET ?', [{
      branch_id:        branch,
      customer_id:      d.customer_id,
      amount:           d.amount,
      adjusted_amount:  0,
      balance_amount:   d.amount,
      payment_mode:     d.payment_mode || 'Cash',
      reference_number: d.reference_number || '',
      advance_date:     d.advance_date,
      notes:            d.notes || '',
      status:           'Pending',
      created_by:       req.user.id,
    }]);
    res.json({ id: r.insertId, message: 'Customer advance recorded' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── CUSTOMER POs ──────────────────────────────────────────────────────────────

router.get('/customer-pos', auth, async (req, res) => {
  try {
    const branch = req.query.branch_id || req.user.branch_id;
    const [rows] = await db.query(`
      SELECT cp.*, c.name as customer_name, c.gst_number,
      (SELECT COALESCE(SUM(ii.quantity),0) FROM invoice_items ii JOIN invoices iv ON iv.id=ii.invoice_id
         WHERE iv.customer_id=cp.customer_id AND iv.branch_id=cp.branch_id
           AND iv.po_reference=cp.po_number AND COALESCE(iv.is_cancelled,0)=0) AS dispatched_qty,
      (SELECT COALESCE(SUM(pi.quantity),0) FROM customer_po_items pi WHERE pi.po_id=cp.id) AS ordered_qty
      FROM customer_pos cp
      JOIN customers c ON c.id=cp.customer_id
      WHERE cp.branch_id=? ORDER BY cp.po_date DESC`, [branch]);
    res.json(rows);
  } catch(e) {
    // Never hide the POs because of the dispatch calculation: fall back to the plain list
    console.error('customer-pos list (with dispatch) failed:', e.message);
    try {
      const branch = req.query.branch_id || req.user.branch_id;
      const [rows] = await db.query(`
        SELECT cp.*, c.name as customer_name, c.gst_number
        FROM customer_pos cp JOIN customers c ON c.id=cp.customer_id
        WHERE cp.branch_id=? ORDER BY cp.po_date DESC`, [branch]);
      res.json(rows);
    } catch(e2) { res.status(500).json({ error: e2.message }); }
  }
});

// Optional columns on customer_pos are used only if they exist in the database
let _cpoCols = null;
async function customerPoCols() {
  if (_cpoCols) return _cpoCols;
  const [cols] = await db.query('SHOW COLUMNS FROM customer_pos');
  _cpoCols = cols.map(c => c.Field);
  return _cpoCols;
}
const CPO_EXTRA = ['buyer_address', 'shipping_address', 'incoterms'];

async function saveCustomerPoItems(conn, poId, items) {
  await conn.query('DELETE FROM customer_po_items WHERE po_id=?', [poId]);
  for (const it of (items || [])) {
    if (!it.material_id) continue;
    await conn.query('INSERT INTO customer_po_items SET ?', [{
      po_id: poId, material_id: it.material_id,
      hsn_code: it.hsn_code||'', quantity: it.quantity||0,
      unit: it.unit||'Kg', rate: it.rate||0,
      taxable_value: it.taxable_value||0, total_value: it.total_value||0,
    }]);
  }
}

router.post('/customer-pos', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const d = req.body;
    const branch = d.branch_id || req.user.branch_id;
    const cols = await customerPoCols();
    const row = {
      branch_id:      branch,
      customer_id:    d.customer_id,
      po_number:      d.po_number,
      po_date:        d.po_date,
      delivery_date:  d.delivery_date || null,
      payment_terms:  d.payment_terms || '30 days',
      total_amount:   d.total_amount || 0,
      notes:          d.notes || '',
      status:         'Pending',
      created_by:     req.user.id,
    };
    CPO_EXTRA.forEach(k => { if (cols.includes(k) && d[k] !== undefined) row[k] = d[k] || ''; });
    const [r] = await conn.query('INSERT INTO customer_pos SET ?', [row]);
    await saveCustomerPoItems(conn, r.insertId, d.items);
    await conn.commit();
    res.json({ id: r.insertId, message: 'Customer PO recorded' });
  } catch(e) { await conn.rollback(); res.status(500).json({ error: e.message }); }
  finally { conn.release(); }
});

// One customer PO with its item lines (used by the Edit screen)
router.get('/customer-pos/:id', auth, async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT cp.*, c.name as customer_name, c.gst_number, c.state as customer_state
      FROM customer_pos cp JOIN customers c ON c.id=cp.customer_id WHERE cp.id=?`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Customer PO not found' });
    const [items] = await db.query(`
      SELECT i.*, m.name as material_name
      FROM customer_po_items i LEFT JOIN materials m ON m.id=i.material_id
      WHERE i.po_id=? ORDER BY i.id`, [req.params.id]);
    res.json({ ...rows[0], items });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// FULL EDIT of a customer PO: header fields and every item line.
// Without an `items` array only the header fields sent are updated (status sync etc.).
router.put('/customer-pos/:id', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const d = req.body;
    const cols = await customerPoCols();
    const upd = {};
    ['customer_id','po_number','po_date','delivery_date','payment_terms','total_amount','notes','status',...CPO_EXTRA].forEach(k => {
      if (d[k] === undefined || !cols.includes(k)) return;
      upd[k] = (k === 'delivery_date') ? (d[k] || null) : d[k];
    });
    if (Object.keys(upd).length)
      await conn.query('UPDATE customer_pos SET ? WHERE id=?', [upd, req.params.id]);
    if (Array.isArray(d.items))
      await saveCustomerPoItems(conn, req.params.id, d.items);
    await conn.commit();
    res.json({ message: 'Customer PO updated' });
  } catch(e) { await conn.rollback(); res.status(500).json({ error: e.message }); }
  finally { conn.release(); }
});

router.delete('/customer-pos/:id', auth, async (req, res) => {
  try {
    await db.query('DELETE FROM customer_po_items WHERE po_id=?', [req.params.id]);
    await db.query('DELETE FROM customer_pos WHERE id=?', [req.params.id]);
    res.json({ message: 'Deleted' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── INDENTS ───────────────────────────────────────────────────────────────────

router.get('/indents', auth, async (req, res) => {
  try {
    const branch = req.query.branch_id || req.user.branch_id;
    const [rows] = await db.query(`
      SELECT ind.*, c.name as customer_name
      FROM indents ind
      JOIN customers c ON c.id=ind.customer_id
      WHERE ind.branch_id=? ORDER BY ind.indent_date DESC`, [branch]);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/indents', auth, async (req, res) => {
  try {
    const d = req.body;
    const branch = d.branch_id || req.user.branch_id;
    // Get next indent number
    const [[last]] = await db.query(
      `SELECT MAX(CAST(SUBSTRING_INDEX(indent_number,'/',-2) AS UNSIGNED)) as last FROM indents WHERE branch_id=?`, [branch]);
    const nextNum = (last.last || 0) + 1;
    const fy = new Date().getFullYear().toString().slice(-2) + '-' + (new Date().getFullYear()+1).toString().slice(-2);
    const indentNo = `IND/${String(nextNum).padStart(3,'0')}/${fy}`;

    const [r] = await db.query('INSERT INTO indents SET ?', [{
      branch_id:          branch,
      indent_number:      indentNo,
      customer_id:        d.customer_id,
      customer_po_id:     d.customer_po_id || null,
      customer_po_number: d.customer_po_number || '',
      indent_date:        d.indent_date,
      required_date:      d.required_date || null,
      notes:              d.notes || '',
      status:             'Open',
      created_by:         req.user.id,
    }]);
    // Save items
    if (d.items && d.items.length) {
      for (const it of d.items) {
        if (!it.material_id) continue;
        await db.query('INSERT INTO indent_items SET ?', [{
          indent_id: r.insertId, material_id: it.material_id,
          hsn_code: it.hsn_code||'', quantity: it.quantity||0,
          unit: it.unit||'Kg', rate: it.rate||0,
        }]);
      }
    }
    res.json({ id: r.insertId, indent_number: indentNo, message: 'Indent created' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET one indent with its items + the linked customer PO — used to pre-fill the invoice
router.get('/indents/:id', auth, async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT ind.*, c.name as customer_name, c.gst_number, c.state as customer_state,
        c.billing_address, c.shipping_address, c.payment_terms as customer_payment_terms
      FROM indents ind JOIN customers c ON c.id=ind.customer_id
      WHERE ind.id=?`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Indent not found' });
    const [items] = await db.query(`
      SELECT ii.*, m.name as material_name, m.unit as material_unit,
        m.hsn_code as mat_hsn, m.gst_rate, m.sale_rate, m.current_stock
      FROM indent_items ii LEFT JOIN materials m ON m.id=ii.material_id
      WHERE ii.indent_id=? ORDER BY ii.id`, [req.params.id]);
    let customer_po = null;
    if (rows[0].customer_po_id) {
      const [po] = await db.query('SELECT * FROM customer_pos WHERE id=?', [rows[0].customer_po_id]);
      customer_po = po[0] || null;
    }
    res.json({ ...rows[0], items, customer_po });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.put('/indents/:id', auth, async (req, res) => {
  try {
    await db.query('UPDATE indents SET ? WHERE id=?', [req.body, req.params.id]);
    // Customer PO changed on the indent -> carry it to invoices already raised from this indent
    if (req.body.customer_po_id) {
      try {
        const [[po]] = await db.query('SELECT po_number, po_date FROM customer_pos WHERE id=?', [req.body.customer_po_id]);
        if (po) await db.query('UPDATE invoices SET po_reference=?, po_date=? WHERE indent_id=?',
          [po.po_number, po.po_date, req.params.id]);
      } catch (e) { console.error('indent->invoice PO sync skipped:', e.message); }
    }
    res.json({ message: 'Updated' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE PURCHASE ───────────────────────────────────────────────────────────

router.delete('/purchases/:id', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    // Restore stock for each purchase item
    const [items] = await conn.query('SELECT * FROM purchase_items WHERE purchase_id=?', [req.params.id]);
    for (const item of items) {
      await conn.query(
        'UPDATE materials SET current_stock=current_stock-? WHERE id=?',
        [item.quantity, item.material_id]);
      await conn.query(
        'DELETE FROM stock_movements WHERE reference_type="purchase" AND reference_id=?',
        [req.params.id]);
    }
    await conn.query('DELETE FROM purchase_items WHERE purchase_id=?', [req.params.id]);
    await conn.query('DELETE FROM purchases WHERE id=?', [req.params.id]);
    await conn.commit();
    res.json({ message: 'Purchase deleted' });
  } catch(e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally { conn.release(); }
});

module.exports = router;
