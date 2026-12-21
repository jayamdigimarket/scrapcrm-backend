const router = require('express').Router();
const auth   = require('../middleware/auth');
const db     = require('../config/db');
const { movingAverage, cogsBetween } = require('../config/costing');

router.get('/', auth, async (req, res) => {
  try {
    const branch  = req.query.branch_id || req.user.branch_id;
    const period  = req.query.period || 'month';
    const year    = parseInt(req.query.year) || new Date().getFullYear();
    const quarter = req.query.quarter ? parseInt(req.query.quarter) : null;

    // Build date range
    let dateFrom, dateTo;
    const now = new Date();

    if (quarter) {
      const qStart = (quarter - 1) * 3;
      dateFrom = new Date(year, qStart, 1).toISOString().split('T')[0];
      dateTo   = new Date(year, qStart + 3, 0).toISOString().split('T')[0];
    } else if (period === 'today') {
      dateFrom = dateTo = now.toISOString().split('T')[0];
    } else if (period === 'week') {
      const d = new Date(now);
      d.setDate(d.getDate() - 7);
      dateFrom = d.toISOString().split('T')[0];
      dateTo   = now.toISOString().split('T')[0];
    } else if (period === 'month') {
      dateFrom = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
      dateTo   = now.toISOString().split('T')[0];
    } else if (period === 'year') {
      dateFrom = `${year}-04-01`; // Financial year April-March
      dateTo   = `${year + 1}-03-31`;
    } else {
      dateFrom = `${year}-04-01`;
      dateTo   = `${year + 1}-03-31`;
    }

    // ── KPIs ─────────────────────────────────────────────────────────────────
    const [[sales]]      = await db.query(`SELECT COALESCE(SUM(total_amount),0) v FROM invoices WHERE COALESCE(is_cancelled,0)=0 AND branch_id=? AND invoice_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]);
    const [[purchases]]  = await db.query(`SELECT COALESCE(SUM(total_amount),0) v FROM purchases WHERE branch_id=? AND purchase_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]);
    const [[expenses]]   = await db.query(`SELECT COALESCE(SUM(amount),0) v FROM expenses WHERE branch_id=? AND expense_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]);
    const [[wages]]      = await db.query(`SELECT COALESCE(SUM(wage_amount),0) v FROM attendance WHERE branch_id=? AND attendance_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]);
    const [[receivables]]= await db.query(`SELECT COALESCE(SUM(balance_due),0) v FROM invoices WHERE COALESCE(is_cancelled,0)=0 AND branch_id=? AND balance_due>0`, [branch]);
    const [[payables]]   = await db.query(`SELECT COALESCE(SUM(balance_due),0) v FROM purchases WHERE branch_id=? AND balance_due>0`, [branch]);
    // GST Receivable = Total GST collected from customers in the period (for GST filing)
    const [[gstRec]]     = await db.query(`SELECT COALESCE(SUM(cgst_amount+sgst_amount+igst_amount),0) v FROM invoices WHERE COALESCE(is_cancelled,0)=0 AND branch_id=? AND invoice_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]);
    // GST Payable = GST paid on purchases (input tax / what we owe to govt net)
    const [[gstPay]]     = await db.query(`SELECT COALESCE(SUM(cgst_amount+sgst_amount+igst_amount),0) v FROM purchases WHERE branch_id=? AND purchase_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]);

    // ── Profit & Loss (GST is a pass-through, so it is excluded from profit) ──
    // Sales (excl. GST) less applied credit notes
    const [[salesEx]] = await db.query(`SELECT COALESCE(SUM(subtotal),0) v FROM invoices WHERE COALESCE(is_cancelled,0)=0 AND branch_id=? AND invoice_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]);
    const [[cnEx]]    = await db.query(`SELECT COALESCE(SUM(subtotal),0) v FROM credit_notes WHERE branch_id=? AND status='Applied' AND cn_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]).catch(()=>[[{v:0}]]);
    const [[purEx]]   = await db.query(`SELECT COALESCE(SUM(subtotal),0) v FROM purchases WHERE branch_id=? AND purchase_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]);
    // Cost of goods SOLD = qty sold in the period x weighted-average purchase cost of that material
    const [[cogsRow]] = await db.query(`
      SELECT COALESCE(SUM(ii.quantity * COALESCE(
        (SELECT SUM(pi.taxable_value)/NULLIF(SUM(pi.quantity),0)
           FROM purchase_items pi JOIN purchases p ON p.id=pi.purchase_id
          WHERE pi.material_id=ii.material_id AND p.branch_id=?),
        m.purchase_rate, 0)),0) v
      FROM invoice_items ii
      JOIN invoices i ON i.id=ii.invoice_id AND COALESCE(i.is_cancelled,0)=0
      JOIN materials m ON m.id=ii.material_id
      WHERE i.branch_id=? AND i.invoice_date BETWEEN ? AND ?`, [branch,branch,dateFrom,dateTo]);
    const salesNet   = (parseFloat(salesEx.v)||0) - (parseFloat(cnEx.v)||0);
    let cogsVal      = parseFloat(cogsRow.v)||0;
    let movingAvg    = null;
    try { movingAvg = await movingAverage(branch); cogsVal = cogsBetween(movingAvg.cogs, dateFrom, dateTo); }
    catch (e) { console.error('moving average COGS failed, using simple average:', e.message); }
    const grossProfit= salesNet - cogsVal;
    const netProfitVal = grossProfit - (parseFloat(expenses.v)||0) - (parseFloat(wages.v)||0);

    // ── Product sales ─────────────────────────────────────────────────────────
    const [product_sales] = await db.query(`
      SELECT m.name as material_name,
        COALESCE(SUM(ii.quantity),0) as total_qty,
        COALESCE(SUM(ii.taxable_value),0) as total_sales
      FROM invoice_items ii
      JOIN materials m ON m.id=ii.material_id
      JOIN invoices i ON i.id=ii.invoice_id AND COALESCE(i.is_cancelled,0)=0
      WHERE i.branch_id=? AND i.invoice_date BETWEEN ? AND ?
      GROUP BY ii.material_id ORDER BY total_sales DESC LIMIT 8`, [branch,dateFrom,dateTo]);

    // ── Product capabilities ───────────────────────────────────────────────────
    const [cust_caps] = await db.query(`SELECT product_capabilities FROM customers WHERE branch_id=? AND product_capabilities!=''`, [branch]);
    const [sup_caps]  = await db.query(`SELECT product_capabilities FROM suppliers WHERE branch_id=? AND product_capabilities!=''`, [branch]);
    const capMap={};
    cust_caps.forEach(c=>(c.product_capabilities||'').split(',').forEach(p=>{p=p.trim();if(p){if(!capMap[p])capMap[p]={product:p,customers:0,suppliers:0};capMap[p].customers++;}}));
    sup_caps.forEach(s=>(s.product_capabilities||'').split(',').forEach(p=>{p=p.trim();if(p){if(!capMap[p])capMap[p]={product:p,customers:0,suppliers:0};capMap[p].suppliers++;}}));
    const product_capabilities=Object.values(capMap).sort((a,b)=>(b.customers+b.suppliers)-(a.customers+a.suppliers)).slice(0,8);

    // ── Party stats ────────────────────────────────────────────────────────────
    const [[cust_count]] = await db.query(`SELECT COUNT(*) as cnt FROM customers WHERE branch_id=?`, [branch]);
    const [[sup_count]]  = await db.query(`SELECT COUNT(*) as cnt FROM suppliers WHERE branch_id=?`, [branch]);

    // ── Advances balance ───────────────────────────────────────────────────────
    const [[advances_bal]] = await db.query(`SELECT COALESCE(SUM(balance_amount),0) as v FROM supplier_advances WHERE branch_id=?`, [branch]);

    // ── Wages weekly/monthly ───────────────────────────────────────────────────
    const [[wagesWeekly]] = await db.query(`SELECT COALESCE(SUM(wage_amount),0) as v FROM attendance WHERE branch_id=? AND attendance_date>=DATE_SUB(CURDATE(),INTERVAL 7 DAY)`, [branch]);
    const [[wagesMonthly]] = await db.query(`SELECT COALESCE(SUM(wage_amount),0) as v FROM attendance WHERE branch_id=? AND MONTH(attendance_date)=MONTH(CURDATE()) AND YEAR(attendance_date)=YEAR(CURDATE())`, [branch]);

    // ── Recent Invoices ── always show latest regardless of period ──────────
    const [recent_invoices] = await db.query(`
      SELECT i.invoice_number, i.invoice_date, i.total_amount, i.balance_due,
        i.payment_status, c.name as customer
      FROM invoices i JOIN customers c ON c.id=i.customer_id
      WHERE COALESCE(i.is_cancelled,0)=0 AND i.branch_id=?
      ORDER BY i.invoice_date DESC, i.id DESC LIMIT 10`, [branch]);

    // ── Recent POs ────────────────────────────────────────────────────────────
    const [recent_pos] = await db.query(`
      SELECT po.po_number, po.po_date, po.total_amount, po.status, s.name as supplier_name
      FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id
      WHERE po.branch_id=?
      ORDER BY po.po_date DESC LIMIT 6`, [branch]);

    // ── Recent Customer POs (Open until dispatched qty covers ordered qty) ──
    let recent_customer_pos = [];
    try {
      const [rows] = await db.query(`
        SELECT cp.po_number, cp.po_date, cp.total_amount, cp.status, c.name as customer_name,
      (SELECT COALESCE(SUM(ii.quantity),0) FROM invoice_items ii JOIN invoices iv ON iv.id=ii.invoice_id AND COALESCE(iv.is_cancelled,0)=0
         WHERE iv.customer_id=cp.customer_id AND iv.branch_id=cp.branch_id
           AND iv.po_reference=cp.po_number AND COALESCE(iv.is_cancelled,0)=0) AS dispatched_qty,
      (SELECT COALESCE(SUM(pi.quantity),0) FROM customer_po_items pi WHERE pi.po_id=cp.id) AS ordered_qty
        FROM customer_pos cp JOIN customers c ON c.id=cp.customer_id
        WHERE cp.branch_id=? ORDER BY cp.po_date DESC, cp.id DESC LIMIT 6`, [branch]);
      recent_customer_pos = rows.map(r => ({ ...r,
        status: (r.status === 'Closed' || (+r.dispatched_qty > 0 && +r.dispatched_qty >= +r.ordered_qty)) ? 'Closed' : 'Open' }));
    } catch (e) { console.error('recent_customer_pos', e.message); }

    // ── Stock Summary ─────────────────────────────────────────────────────────
    const [stock_summary] = await db.query(`
      SELECT m.name, m.current_stock, m.min_stock, m.unit, m.purchase_rate,
        CASE WHEN m.current_stock<=0 THEN 'Critical' WHEN m.current_stock<=m.min_stock THEN 'Low' ELSE 'Good' END as status,
        COALESCE(
          (SELECT SUM(pi.taxable_value) / NULLIF(SUM(pi.quantity),0)
           FROM purchase_items pi
           JOIN purchases p ON p.id=pi.purchase_id
           WHERE pi.material_id=m.id AND p.branch_id=?),
          m.purchase_rate
        ) as avg_purchase_price
      FROM materials m WHERE m.branch_id=? AND m.is_active=1 ORDER BY m.current_stock ASC`, [branch, branch]);
    // Use the moving weighted-average cost (existing stock + new purchases) for the average price
    if (movingAvg) {
      const [ids] = await db.query('SELECT id, name FROM materials WHERE branch_id=?', [branch]);
      const byName = {}; ids.forEach(r => { byName[r.name] = r.id; });
      stock_summary.forEach(s => {
        const a = movingAvg.avg[byName[s.name]];
        if (a > 0) s.avg_purchase_price = Math.round(a * 100) / 100;
      });
    }

    // ── Production Summary ────────────────────────────────────────────────────
    const [production_summary] = await db.query(`
      SELECT m.name as material_name,
        COALESCE(SUM(pe.output_quantity),0) as total_output,
        COALESCE(SUM(pe.input_quantity),0) as total_input,
        COALESCE(SUM(pe.wastage_quantity),0) as total_wastage,
        COUNT(pe.id) as entry_count
      FROM production_entries pe
      JOIN materials m ON m.id=pe.output_material_id
      WHERE pe.branch_id=? AND pe.production_date BETWEEN ? AND ?
      GROUP BY pe.output_material_id
      ORDER BY total_output DESC`, [branch,dateFrom,dateTo]);

    // ── Wages Summary ─────────────────────────────────────────────────────────
    const [[wagesSummary]] = await db.query(`
      SELECT
        COALESCE(SUM(wage_amount),0) as total,
        COALESCE(AVG(wage_amount),0) as avg_daily,
        SUM(CASE WHEN status='Present' THEN 1 ELSE 0 END) as present_days,
        SUM(CASE WHEN status='Absent' THEN 1 ELSE 0 END) as absent_days
      FROM attendance WHERE branch_id=? AND attendance_date BETWEEN ? AND ?`, [branch,dateFrom,dateTo]);

    // ── Employee Attendance ───────────────────────────────────────────────────
    const [employee_attendance] = await db.query(`
      SELECT e.name,
        SUM(CASE WHEN a.status='Present' THEN 1 ELSE 0 END) as present_days,
        COUNT(a.id) as total_days,
        COALESCE(SUM(a.wage_amount),0) as total_wages
      FROM employees e
      LEFT JOIN attendance a ON a.employee_id=e.id AND a.attendance_date BETWEEN ? AND ?
      WHERE e.branch_id=? AND e.is_active=1
      GROUP BY e.id ORDER BY total_wages DESC LIMIT 8`, [dateFrom,dateTo,branch]);

    // ── Supplier Alerts ───────────────────────────────────────────────────────
    const [supplier_alerts] = await db.query(`
      SELECT s.name, s.city, s.phone,
        MAX(p.purchase_date) as last_receipt,
        DATEDIFF(CURDATE(), COALESCE(MAX(p.purchase_date), DATE_SUB(CURDATE(), INTERVAL 99 DAY))) as days_since
      FROM suppliers s
      LEFT JOIN purchases p ON p.supplier_id=s.id AND p.branch_id=?
      WHERE s.branch_id=?
      GROUP BY s.id
      HAVING days_since > 7 OR last_receipt IS NULL
      ORDER BY days_since DESC LIMIT 5`, [branch,branch]);

    // ── Bank Accounts ─────────────────────────────────────────────────────────
    const [bank_accounts] = await db.query(
      'SELECT bank_name, account_name, current_balance FROM bank_accounts WHERE branch_id=? AND is_active=1', [branch]);

    res.json({
      kpis: {
        advances_balance: parseFloat(advances_bal.v)||0,
        sales:         parseFloat(sales.v)||0,
        purchases:     parseFloat(purchases.v)||0,
        expenses:      parseFloat(expenses.v)||0,
        wages:         parseFloat(wages.v)||0,
        sales_ex_gst:  salesNet,
        purchases_ex_gst: parseFloat(purEx.v)||0,
        cogs:          cogsVal,
        gross_profit:  grossProfit,
        net_profit:    netProfitVal,
        net_gst_payable: (parseFloat(gstRec.v)||0) - (parseFloat(gstPay.v)||0),
        receivables:   parseFloat(receivables.v)||0,
        payables:      parseFloat(payables.v)||0,
        gst_receivable:parseFloat(gstRec.v)||0,
        gst_payable:   parseFloat(gstPay.v)||0,
        bank_balance:  bank_accounts.reduce((s,b)=>s+(parseFloat(b.current_balance)||0), 0),
      },
      recent_invoices,
      recent_pos,
      recent_customer_pos,
      stock_summary,
      production_summary,
      wages_summary: {
        total:        parseFloat(wagesSummary.total)||0,
        avg_daily:    parseFloat(wagesSummary.avg_daily)||0,
        present_days: parseInt(wagesSummary.present_days)||0,
        absent_days:  parseInt(wagesSummary.absent_days)||0,
        weekly:       parseFloat(wagesWeekly.v)||0,
        monthly:      parseFloat(wagesMonthly.v)||0,
      },
      employee_attendance,
      supplier_alerts,
      bank_accounts,
      product_sales,
      product_capabilities,
      party_stats: { customer_count: parseInt(cust_count.cnt)||0, supplier_count: parseInt(sup_count.cnt)||0 },
      period: { from: dateFrom, to: dateTo, period, year, quarter },
    });
  } catch(e) {
    console.error('Dashboard error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
