import { json, newId, hasText, parseJson, nowIso, readBody } from '../../_lib/http.js';
import { requireAuth } from '../../_lib/auth.js';
import { getCompanyInfo, getConfiguredCompanyInfo } from '../../_lib/company.js';
import { renderDocumentHtml } from '../../_lib/document-renderer.js';
import { computeCbm, computeProfitForOrder, getOrderQuoteExchangeRate } from '../../_lib/calc-engine.js';
import { getLatestExchangeRate } from '../../_lib/rates.js';
import { sendEmailViaResend } from '../../_lib/mailer.js';

// Issuing a document of `type` is only allowed while the order is in one of
// `allowedFrom`. First issuance advances status to `nextStatus`; issuing
// again while already at `nextStatus` is treated as a revision (status
// unchanged, version bumped).
const DOCUMENT_RULES = {
  quote: { allowedFrom: ['quoted'], nextStatus: 'quoted' },
  pi: { allowedFrom: ['quoted', 'pi_issued'], nextStatus: 'pi_issued' },
  packing_list: { allowedFrom: ['confirmed', 'packing_ready'], nextStatus: 'packing_ready' },
  invoice: { allowedFrom: ['packing_ready', 'invoiced'], nextStatus: 'invoiced' }
};

// Business events that are not document issuance (deposit received, balance
// paid, closing the deal, or losing it at any open stage).
const ACTION_RULES = {
  confirm: { allowedFrom: ['pi_issued'], nextStatus: 'confirmed' },
  close: { allowedFrom: ['paid'], nextStatus: 'closed' },
  mark_lost: { allowedFrom: ['quoted', 'pi_issued', 'confirmed', 'packing_ready', 'invoiced'], nextStatus: 'lost' }
};

const DOC_NO_PREFIX = { quote: 'QT', pi: 'PI', packing_list: 'PL', invoice: 'INV' };
const PRODUCTION_STATUSES = new Set(['not_started', 'in_production', 'quality_inspection', 'ready_to_ship', 'shipped']);
const FULFILLMENT_TIMELINE_NODES = ['production', 'inspection', 'booking', 'customs', 'shipped'];

// 报关材料通用模板：新订单在首次进入出运阶段时按此生成默认清单。
// item_key 稳定标识（用于幂等生成），label 为展示名。
const CUSTOMS_TEMPLATE = [
  { key: 'commercial_invoice', label: '商业发票 Commercial Invoice' },
  { key: 'packing_list', label: '装箱单 Packing List' },
  { key: 'contract', label: '销售合同 Contract（客户签字盖章回传）' },
  { key: 'customs_authorization', label: '报关委托书' },
  { key: 'declaration_draft', label: '报关单草稿' },
  { key: 'hs_code', label: 'HS 编码确认' },
  { key: 'inspection_cert', label: '商检/检验证书（法定检验产品）' },
  { key: 'origin_cert', label: '原产地证 CO / FORM A 等' },
  { key: 'verification_form', label: '出口收汇核销单' },
  { key: 'bill_of_lading', label: '提单 BL / 电放' }
];
const CUSTOMS_STATUSES = new Set(['pending', 'ready', 'submitted']);

function normalizeOptionalDate(value) {
  const text = String(value ?? '').trim();
  return text || '';
}

function readFulfillment(input, fallback = {}) {
  const expectedDeliveryDate = normalizeOptionalDate(input.expectedDeliveryDate ?? fallback.expected_delivery_date);
  const estimatedShipmentDate = normalizeOptionalDate(input.estimatedShipmentDate ?? fallback.estimated_shipment_date);
  const actualShipmentDate = normalizeOptionalDate(input.actualShipmentDate ?? fallback.actual_shipment_date);
  const productionStatus = String(input.productionStatus ?? fallback.production_status ?? 'not_started').trim();
  const dates = [expectedDeliveryDate, estimatedShipmentDate, actualShipmentDate];
  if (dates.some((value) => value && !/^\d{4}-\d{2}-\d{2}$/.test(value))) {
    return { error: 'Fulfillment dates must use YYYY-MM-DD.' };
  }
  if (!PRODUCTION_STATUSES.has(productionStatus)) return { error: 'Invalid production status.' };
  return { expectedDeliveryDate, estimatedShipmentDate, actualShipmentDate, productionStatus };
}

function normalizeOrder(row) {
  if (!row) return null;
  const inquiryIds = String(row.inquiry_ids || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return {
    id: row.id,
    orderNo: row.order_no,
    customerId: row.customer_id,
    inquiryId: inquiryIds[0] || null,
    inquiryIds,
    status: row.status,
    currency: row.currency,
    lines: parseJson(row.current_lines_json, []),
    shipping: parseJson(row.shipping_json, {}),
    expectedDeliveryDate: row.expected_delivery_date || '',
    estimatedShipmentDate: row.estimated_shipment_date || '',
    actualShipmentDate: row.actual_shipment_date || '',
    productionStatus: row.production_status || 'not_started',
    fulfillmentTimeline: parseJson(row.fulfillment_timeline_json, {}),
    incoterm: row.incoterm || '',
    depositStatus: row.deposit_status,
    totalAmount: row.total_amount,
    quoteFreightAmount: row.quote_freight_amount === null || row.quote_freight_amount === undefined ? null : Number(row.quote_freight_amount),
    quoteInsuranceAmount: row.quote_insurance_amount === null || row.quote_insurance_amount === undefined ? null : Number(row.quote_insurance_amount),
    quoteFreightItems: parseJson(row.quote_freight_items, []),
    notes: row.notes || '',
    quoteValidDays: Number(row.quote_valid_days ?? 30),
    quoteValidUntil: row.quote_valid_until || '',
    quoteExchangeRate: row.quote_exchange_rate === null || row.quote_exchange_rate === undefined ? null : Number(row.quote_exchange_rate),
    quoteExchangeRateDate: row.quote_exchange_rate_date || '',
    createdBy: row.created_by || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const ORDER_WITH_INQUIRIES_SELECT = `
  SELECT sales_orders.*, GROUP_CONCAT(sales_order_inquiries.inquiry_id) AS inquiry_ids
  FROM sales_orders
  LEFT JOIN sales_order_inquiries ON sales_order_inquiries.order_id = sales_orders.id
`;

async function getOrderWithInquiries(env, id) {
  return env.DB.prepare(`${ORDER_WITH_INQUIRIES_SELECT}
    WHERE sales_orders.id = ?
    GROUP BY sales_orders.id
  `).bind(id).first();
}

function normalizeDocument(row) {
  if (!row) return null;
  return {
    id: row.id,
    orderId: row.order_id,
    type: row.type,
    version: row.version,
    docNo: row.doc_no,
    snapshot: parseJson(row.snapshot_json, {}),
    issuedBy: row.issued_by || null,
    issuedAt: row.issued_at,
    mailTo: row.mail_to || '',
    mailStatus: row.mail_status || 'not_sent',
    mailSentAt: row.mail_sent_at || null,
    mailMessageId: row.mail_message_id || null,
    mailAttemptedAt: row.mail_attempted_at || null,
    mailError: row.mail_error || '',
    status: row.status || 'active',
    voidedAt: row.voided_at || null,
    voidedBy: row.voided_by || null,
    voidReason: row.void_reason || ''
  };
}

function normalizePayment(row) {
  if (!row) return null;
  return { id: row.id, orderId: row.order_id, type: row.payment_type, amount: Number(row.amount || 0), currency: row.currency, receivedAt: row.received_at, referenceNo: row.reference_no || '', note: row.note || '', createdAt: row.created_at };
}

function normalizeCustomsItem(row) {
  if (!row) return null;
  return {
    id: row.id,
    orderId: row.order_id,
    itemKey: row.item_key,
    label: row.label,
    status: row.status || 'pending',
    checkedBy: row.checked_by || null,
    checkedAt: row.checked_at || null,
    note: row.note || '',
    docId: row.doc_id || null,
    sortOrder: Number(row.sort_order || 0)
  };
}

async function listCustomsItems(env, orderId) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM order_customs_items WHERE order_id = ? ORDER BY sort_order ASC, created_at ASC'
  ).bind(orderId).all();
  return (results || []).map(normalizeCustomsItem);
}

// 清单项 ← 已出具文档的自动映射：系统单据可直接充当对应报关材料。
const CUSTOMS_DOC_LINKS = {
  packing_list: 'packing_list',      // 装箱单
  commercial_invoice: 'invoice',     // 商业发票
  contract: 'pi'                     // 销售合同 ← PI（形式发票即合同依据）
};

// 给清单项标注可关联的已出具单据版本列表（同类型可能多版本），并回显用户已选版本。
// 报关需与客户实际拿到的单据一致，故只关联「已发送(sent/accepted)」的版本。
async function attachLinkedDocs(env, orderId, items) {
  const { results } = await env.DB.prepare(
    "SELECT id, type, doc_no, version, issued_at, mail_status FROM documents WHERE order_id = ? AND status = 'active' ORDER BY issued_at ASC"
  ).bind(orderId).all();
  const byType = new Map();
  for (const row of results || []) {
    if (!byType.has(row.type)) byType.set(row.type, []);
    byType.get(row.type).push(row);
  }
  const isSent = (v) => ['sent', 'accepted'].includes(v.mail_status);
  return items.map((item) => {
    const docType = CUSTOMS_DOC_LINKS[item.itemKey];
    // 只保留「已发送」的版本；未发送/发送失败的版本不可用于报关，不进入可选列表。
    const sentVersions = docType ? (byType.get(docType) || []).filter(isSent) : [];
    if (!sentVersions.length) return item;
    // 用户已选版本若仍在已发送列表里则保留，否则取已发送的最新版。
    const chosen = sentVersions.find((v) => v.id === item.docId)
      || sentVersions[sentVersions.length - 1];
    return {
      ...item,
      linkedDocs: sentVersions.map((v) => ({
        id: v.id, docNo: v.doc_no, version: v.version, issuedAt: v.issued_at,
        mailStatus: v.mail_status || 'not_sent'
      })),
      linkedDocId: chosen.id,
      linkedDoc: {
        type: docType, docNo: chosen.doc_no, version: chosen.version, issuedAt: chosen.issued_at,
        mailStatus: chosen.mail_status || 'not_sent'
      }
    };
  });
}

// 幂等生成默认报关清单：若订单尚无任何 customs item 则按模板补齐。
async function ensureCustomsTemplate(env, orderId) {
  const existing = await listCustomsItems(env, orderId);
  if (existing.length) return existing;
  const now = nowIso();
  const stmts = CUSTOMS_TEMPLATE.map((item, index) => env.DB.prepare(
    'INSERT INTO order_customs_items (id, order_id, item_key, label, status, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(newId('cst'), orderId, item.key, item.label, 'pending', index, now, now));
  await env.DB.batch(stmts);
  return listCustomsItems(env, orderId);
}

function normalizeFinancial(row) {
  return {
    actualProductCost: row.actual_product_cost === null || row.actual_product_cost === undefined ? null : Number(row.actual_product_cost),
    actualFreight: row.actual_freight === null || row.actual_freight === undefined ? null : Number(row.actual_freight),
    bankFee: row.bank_fee === null || row.bank_fee === undefined ? null : Number(row.bank_fee),
    otherFee: row.other_fee === null || row.other_fee === undefined ? null : Number(row.other_fee),
    currency: row.financial_currency || row.currency || '',
    note: row.financial_note || '',
    lockedAt: row.financial_locked_at || null,
    lockedBy: row.financial_locked_by || null
  };
}

function computeTotal(lines) {
  return (Array.isArray(lines) ? lines : []).reduce((sum, line) => {
    const qty = Number(line.qty) || 0;
    const unitPrice = Number(line.unitPrice) || 0;
    return sum + qty * unitPrice;
  }, 0);
}

// 报价阶段费用明细：8 项货代费用按贸易条款分类。
// 透明项（列给客户、计入对外报价合计 total_amount）：ocean_freight/insurance/destination_charges/duty。
// 内部项（仅内部核算，不列给客户、不计入 total_amount）：trucking/customs_clearance/port_charges/other。
const QUOTE_TRANSPARENT_KEYS = ['ocean_freight', 'insurance', 'destination_charges', 'duty'];

// 报价阶段费用：把 8 项明细中卖方承担的部分，按透明/内部分类，并把非订单币种（如 CNY）
// 换算为订单币种。CNY→订单币种优先用「订单币种→CNY」当日汇率取倒数（与锁定汇率同一基准），避免引入偏差。
async function computeQuoteCharges(env, { orderCurrency, incoterm, items }) {
  const sellerKeys = new Set(INCOTERM_SELLER_FREIGHT[String(incoterm || '').trim().toUpperCase()] || []);
  const today = nowIso().slice(0, 10);
  let ccyToCnyRate = null;

  async function toOrderCurrency(amount, currency) {
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) return 0;
    const cur = String(currency || orderCurrency).trim().toUpperCase();
    if (cur === orderCurrency) return Math.round(amt * 100) / 100;
    if (orderCurrency !== 'CNY' && cur === 'CNY') {
      if (ccyToCnyRate === null) {
        const rate = await getLatestExchangeRate(env, orderCurrency, 'CNY', today);
        ccyToCnyRate = rate && Number(rate.rate) ? Number(rate.rate) : 0;
      }
      if (ccyToCnyRate) return Math.round((amt / ccyToCnyRate) * 100) / 100;
    }
    const rate = await getLatestExchangeRate(env, cur, orderCurrency, today);
    return rate && Number(rate.rate) ? Math.round((amt * rate.rate) * 100) / 100 : 0;
  }

  const normalized = normalizeFreightItems(items);
  let transparent = 0;
  let internal = 0;
  const amounts = { ocean_freight: 0, insurance: 0, destination_charges: 0, duty: 0 };
  const sellerItems = [];
  for (const item of normalized) {
    // other 恒视为卖方承担；其余需在卖方承担列表中，买方承担项不参与。
    if (!sellerKeys.has(item.key) && item.key !== 'other') continue;
    const converted = await toOrderCurrency(item.amount, item.currency);
    if (converted > 0) sellerItems.push({ key: item.key, amount: converted, currency: orderCurrency });
    if (QUOTE_TRANSPARENT_KEYS.includes(item.key)) {
      transparent += converted;
      amounts[item.key] = converted;
    } else {
      internal += converted;
    }
  }
  return {
    items: sellerItems,
    transparent: Math.round(transparent * 100) / 100,
    internal: Math.round(internal * 100) / 100,
    oceanFreight: Math.round(amounts.ocean_freight * 100) / 100,
    insurance: Math.round(amounts.insurance * 100) / 100,
    destinationCharges: Math.round(amounts.destination_charges * 100) / 100,
    duty: Math.round(amounts.duty * 100) / 100
  };
}

function freezeSeller(company) {
  return {
    name: String(company?.name || ''),
    legalName: String(company?.legalName || ''),
    addressLines: Array.isArray(company?.addressLines) ? company.addressLines.map((item) => String(item)) : [],
    email: String(company?.email || ''),
    phone: String(company?.phone || ''),
    website: String(company?.website || ''),
    registrationNo: String(company?.registrationNo || ''),
    taxId: String(company?.taxId || ''),
    exportId: String(company?.exportId || ''),
    bankInfo: Array.isArray(company?.bankInfo) ? company.bankInfo.map((item) => String(item)) : []
  };
}

function freezeBuyer(customer) {
  return {
    name: String(customer?.name || ''),
    company: String(customer?.company || ''),
    country: String(customer?.country || ''),
    email: String(customer?.email || ''),
    phone: String(customer?.phone || ''),
    shippingAddress: String(customer?.shipping_address || customer?.shippingAddress || ''),
    billingAddress: String(customer?.billing_address || customer?.billingAddress || ''),
    importerName: String(customer?.importer_name || customer?.importerName || ''),
    importerId: String(customer?.importer_id || customer?.importerId || ''),
    consigneeName: String(customer?.consignee_name || customer?.consigneeName || ''),
    consigneeAddress: String(customer?.consignee_address || customer?.consigneeAddress || ''),
    notifyPartyName: String(customer?.notify_party_name || customer?.notifyPartyName || ''),
    notifyPartyAddress: String(customer?.notify_party_address || customer?.notifyPartyAddress || ''),
    paymentTerms: String(customer?.payment_terms || customer?.paymentTerms || '')
  };
}

function freezeProduct(product, productId) {
  return {
    id: String(product?.id || productId || ''),
    sku: String(product?.sku || productId || ''),
    name: String(product?.name || productId || ''),
    category: String(product?.category || ''),
    hsCode: String(parseJson(product?.spec_json, product?.spec || {})?.hsCode || ''),
    originCountry: String(parseJson(product?.spec_json, product?.spec || {})?.originCountry || ''),
    unit: String(parseJson(product?.spec_json, product?.spec || {})?.unit || ''),
    packaging: parseJson(product?.packaging_json, product?.packaging || {})
  };
}

async function loadSnapshotProducts(env, lines) {
  const products = new Map();
  const ids = [...new Set((lines || []).map((line) => line.productId).filter(Boolean))];
  if (!ids.length) return products;
  const placeholders = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT id, sku, name, category, spec_json, packaging_json FROM products WHERE id IN (${placeholders})`
  ).bind(...ids).all();
  for (const product of results || []) products.set(product.id, product);
  return products;
}

async function buildDocumentSnapshot(env, { order, customer, type, lines, notes = '' }) {
  const liveLines = Array.isArray(lines) ? lines : [];
  const products = await loadSnapshotProducts(env, liveLines);
  const frozenLines = liveLines.map((line) => ({
    productId: line.productId,
    qty: Number(line.qty) || 0,
    unitPrice: Number(line.unitPrice) || 0,
    spec: String(line.spec || '').trim(),
    product: freezeProduct(products.get(line.productId), line.productId)
  }));
  const shipping = parseJson(order.shipping_json, {});
  const packing = type === 'packing_list'
    ? await computeCbm(env, { lines: liveLines.map((line) => ({ productId: line.productId, qty: line.qty })) })
    : null;

  // 报价有效期：由有效天数算出截止日期（出具日 + 天数 - 1 天）。
  const validDays = Number(order.quote_valid_days ?? 30) || 30;
  const today = nowIso().slice(0, 10);
  const validUntil = addDays(today, validDays - 1);

  // 汇率锁定：仅价格型单据（quote/pi）需要，锁定「报价币种 → 人民币」当天汇率。
  let exchangeRate = null;
  let exchangeRateDate = '';
  if (type === 'quote' || type === 'pi') {
    const currency = String(order.currency || '').trim().toUpperCase();
    if (currency && currency !== 'CNY') {
      const rate = await getLatestExchangeRate(env, currency, 'CNY', today);
      if (rate && Number(rate.rate)) {
        exchangeRate = Number(rate.rate);
        exchangeRateDate = rate.effectiveDate || today;
      }
    }
  }

  // 报价费用分项（订单币种）：货值小计 + 透明项（海运费/保险/目的港费用/关税）。
  // 内部项（拖车/报关/港杂/其他）仅内部核算，不计入 total_amount、不列给客户。
  const subtotal = Math.round(computeTotal(liveLines) * 100) / 100;
  const freightAmount = Number(order.quote_freight_amount || 0);
  const insuranceAmount = Number(order.quote_insurance_amount || 0);
  const grandTotal = Math.round(Number(order.total_amount || 0) * 100) / 100;
  const quoteFreightItems = parseJson(order.quote_freight_items, []);
  const amountOf = (key) => {
    const item = quoteFreightItems.find((it) => it.key === key);
    return item ? Number(item.amount) || 0 : 0;
  };
  const destinationCharges = amountOf('destination_charges');
  const duty = amountOf('duty');
  const internalCharges = Math.round(quoteFreightItems.reduce((sum, it) =>
    QUOTE_TRANSPARENT_KEYS.includes(it.key) ? sum : sum + (Number(it.amount) || 0), 0) * 100) / 100;

  return {
    snapshotVersion: 5,
    seller: freezeSeller(await getConfiguredCompanyInfo(env)),
    buyer: freezeBuyer(customer),
    order: {
      orderNo: String(order.order_no || ''),
      currency: String(order.currency || ''),
      incoterm: String(order.incoterm || ''),
      expectedDeliveryDate: String(order.expected_delivery_date || ''),
      estimatedShipmentDate: String(order.estimated_shipment_date || ''),
      actualShipmentDate: String(order.actual_shipment_date || '')
    },
    lines: frozenLines,
    currency: String(order.currency || ''),
    incoterm: String(order.incoterm || ''),
    subtotal,
    freightAmount: freightAmount > 0 ? Math.round(freightAmount * 100) / 100 : null,
    insuranceAmount: insuranceAmount > 0 ? Math.round(insuranceAmount * 100) / 100 : null,
    destinationCharges: destinationCharges > 0 ? Math.round(destinationCharges * 100) / 100 : null,
    duty: duty > 0 ? Math.round(duty * 100) / 100 : null,
    internalCharges,
    quoteFreightItems,
    grandTotal,
    totalAmount: grandTotal,
    quoteValidityDays: validDays,
    quoteValidUntil: validUntil,
    exchangeRate,
    exchangeRateDate,
    shipping,
    packing,
    notes: String(notes || '')
  };
}

// 计算「日期 + n 天」，返回 YYYY-MM-DD。
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// 汇率偏离检查：对比订单锁定汇率 vs 当天最新汇率，返回偏离信息（用于后台提醒）。
const RATE_DEVIATION_THRESHOLD = 0.02; // ±2%
async function computeRateDeviation(env, order) {
  const lockedRate = Number(order.quote_exchange_rate);
  const currency = String(order.currency || '').trim().toUpperCase();
  if (!lockedRate || !currency || currency === 'CNY') return null;
  const today = nowIso().slice(0, 10);
  const latest = await getLatestExchangeRate(env, currency, 'CNY', today);
  if (!latest || !Number(latest.rate)) return null;
  const currentRate = Number(latest.rate);
  const deviation = (currentRate - lockedRate) / lockedRate;
  return {
    lockedRate,
    currentRate,
    deviation,
    lockedDate: order.quote_exchange_rate_date || '',
    currentDate: latest.effectiveDate || today,
    threshold: RATE_DEVIATION_THRESHOLD,
    exceeded: Math.abs(deviation) >= RATE_DEVIATION_THRESHOLD
  };
}

async function buildDocumentRenderData(env, order, doc) {
  const snapshot = doc.snapshot || {};
  const lines = snapshot.lines || [];
  const productMap = new Map();
  lines.forEach((line) => {
    if (line?.product) productMap.set(line.productId, line.product);
  });

  // Legacy records did not contain full snapshots. Keep them readable while
  // all documents issued from snapshotVersion 2 onward remain self-contained.
  const needsCustomerFallback = !snapshot.buyer;
  const needsProductFallback = lines.some((line) => !line.product);
  const customer = needsCustomerFallback
    ? await env.DB.prepare('SELECT * FROM customers WHERE id = ?').bind(order.customer_id).first()
    : null;
  if (needsProductFallback) {
    const fallbackProducts = await loadSnapshotProducts(env, lines);
    fallbackProducts.forEach((product, id) => productMap.set(id, { ...product, packaging: parseJson(product.packaging_json, {}) }));
  }
  const cbmResult = doc.type === 'packing_list' && !snapshot.packing
    ? await computeCbm(env, { lines: lines.map((line) => ({ productId: line.productId, qty: line.qty })) })
    : null;
  return {
    customer: snapshot.buyer || (customer ? freezeBuyer(customer) : null),
    productMap,
    company: snapshot.seller || freezeSeller(getCompanyInfo(env)),
    cbmResult
  };
}

async function nextOrderSequence(env, dateStr) {
  const { results } = await env.DB.prepare(
    "SELECT COUNT(*) as count FROM sales_orders WHERE substr(order_no, 1, 2) = 'SO' AND substr(created_at, 1, 10) = ?"
  ).bind(dateStr).all();
  return (results?.[0]?.count || 0) + 1;
}

async function nextDocumentSequence(env, type, dateStr) {
  const { results } = await env.DB.prepare(
    'SELECT COUNT(*) as count FROM documents WHERE type = ? AND substr(issued_at, 1, 10) = ?'
  ).bind(type, dateStr).all();
  return (results?.[0]?.count || 0) + 1;
}

async function handleListOrders(request, env) {
  const url = new URL(request.url);
  const params = url.searchParams;
  const page = Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(params.get('pageSize') || '20', 10) || 20));
  const status = String(params.get('status') || '').trim();
  const customerId = String(params.get('customerId') || '').trim();
  const inquiryId = String(params.get('inquiryId') || '').trim();

  const conditions = [];
  const bindings = [];
  if (status) { conditions.push('sales_orders.status = ?'); bindings.push(status); }
  if (customerId) { conditions.push('sales_orders.customer_id = ?'); bindings.push(customerId); }
  if (inquiryId) {
    conditions.push('EXISTS (SELECT 1 FROM sales_order_inquiries soi WHERE soi.order_id = sales_orders.id AND soi.inquiry_id = ?)');
    bindings.push(inquiryId);
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS total FROM sales_orders${where}`).bind(...bindings).first();
  const offset = (page - 1) * pageSize;
  const { results } = await env.DB.prepare(`
    ${ORDER_WITH_INQUIRIES_SELECT}${where}
    GROUP BY sales_orders.id
    ORDER BY sales_orders.created_at DESC
    LIMIT ? OFFSET ?
  `).bind(...bindings, pageSize, offset).all();
  return json({ ok: true, items: (results || []).map(normalizeOrder), page, pageSize, total: Number(totalRow?.total || 0) });
}

async function handleOrderDetail(env, id) {
  const row = await getOrderWithInquiries(env, id);
  if (!row) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  const { results: docRows } = await env.DB.prepare('SELECT * FROM documents WHERE order_id = ? ORDER BY issued_at ASC').bind(id).all();
  const { results: paymentRows } = await env.DB.prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY received_at DESC, created_at DESC').bind(id).all();
  const profit = await computeProfitForOrder(env, row);
  const customsItems = await attachLinkedDocs(env, id, await ensureCustomsTemplate(env, id));
  const rateDeviation = await computeRateDeviation(env, row);
  return json({ ok: true, item: {
    ...normalizeOrder(row),
    financial: normalizeFinancial(row),
    profit: profit.ok ? profit : null,
    documents: (docRows || []).map(normalizeDocument),
    payments: (paymentRows || []).map(normalizePayment),
    customsItems,
    rateDeviation
  } });
}

// Creates the SalesOrder aggregate AND its first Document (type='quote') in
// one call — an order without at least a quote snapshot shouldn't exist.
async function handleCreateOrder(request, env, auth) {
  const body = await readBody(request);
  if (!hasText(body.customerId)) return json({ ok: false, error: 'customerId is required.' }, { status: 400 });
  const customer = await env.DB.prepare('SELECT * FROM customers WHERE id = ?').bind(body.customerId).first();
  if (!customer) return json({ ok: false, error: 'customerId does not exist.' }, { status: 400 });

  const inquiryIds = [...new Set((Array.isArray(body.inquiryIds) ? body.inquiryIds : [body.inquiryId])
    .map((id) => String(id || '').trim())
    .filter(Boolean))];
  const inquiries = [];
  for (const inquiryId of inquiryIds) {
    const inquiry = await env.DB.prepare('SELECT id, customer_id, status, timeline_json FROM inquiries WHERE id = ?').bind(inquiryId).first();
    if (!inquiry) return json({ ok: false, error: 'inquiryId does not exist.' }, { status: 400 });
    if (inquiry.customer_id !== body.customerId) {
      return json({ ok: false, error: 'The selected inquiry does not belong to this customer.' }, { status: 400 });
    }
    inquiries.push(inquiry);
  }

  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) return json({ ok: false, error: 'lines must be a non-empty array.' }, { status: 400 });
  for (const line of lines) {
    if (!hasText(line.productId)) return json({ ok: false, error: 'each line requires productId.' }, { status: 400 });
    if (!Number.isFinite(Number(line.qty)) || Number(line.qty) <= 0) {
      return json({ ok: false, error: 'each line requires a positive qty.' }, { status: 400 });
    }
  }

  const currency = String(body.currency || 'USD').trim().toUpperCase();
  const fulfillment = readFulfillment(body);
  if (fulfillment.error) return json({ ok: false, error: fulfillment.error }, { status: 400 });
  const now = nowIso();
  const dateStr = now.slice(0, 10);
  const seq = await nextOrderSequence(env, dateStr);
  const orderNo = `SO-${dateStr.replace(/-/g, '')}-${String(seq).padStart(4, '0')}`;

  const id = newId('so');
  const currentLinesJson = JSON.stringify(lines);
  const subtotal = computeTotal(lines);
  const charges = await computeQuoteCharges(env, {
    orderCurrency: currency,
    incoterm: String(body.incoterm || '').trim(),
    items: body.quoteFreightItems || body.freightItems || []
  });
  // 对外报价总额 = 货值小计 + 卖方承担的透明项（海运费/保险/目的港费用/关税）。
  // 内部项（拖车/报关/港杂/其他）不计入 total_amount，仅存明细用于内部核算。
  const totalAmount = Math.round((subtotal + charges.transparent) * 100) / 100;
  const quoteValidDays = Number.isFinite(Number(body.quoteValidDays)) && Number(body.quoteValidDays) > 0
    ? Math.round(Number(body.quoteValidDays))
    : 30;
  const orderForSnapshot = {
    order_no: orderNo,
    currency,
    incoterm: String(body.incoterm || '').trim(),
    total_amount: totalAmount,
    quote_freight_amount: charges.oceanFreight > 0 ? charges.oceanFreight : null,
    quote_insurance_amount: charges.insurance > 0 ? charges.insurance : null,
    quote_freight_items: charges.items.length ? JSON.stringify(charges.items) : null,
    shipping_json: '{}',
    expected_delivery_date: fulfillment.expectedDeliveryDate,
    estimated_shipment_date: fulfillment.estimatedShipmentDate,
    actual_shipment_date: fulfillment.actualShipmentDate,
    quote_valid_days: quoteValidDays
  };
  const quoteSnapshot = await buildDocumentSnapshot(env, {
    order: orderForSnapshot,
    customer,
    type: 'quote',
    lines,
    notes: String(body.notes || '').trim()
  });

  const docId = newId('doc');
  const docSeq = await nextDocumentSequence(env, 'quote', dateStr);
  const docNo = `${DOC_NO_PREFIX.quote}-${dateStr.replace(/-/g, '')}-${String(docSeq).padStart(4, '0')}`;

  // Order + its founding quote document are created atomically — an order
  // must never exist without at least one document snapshot.
  const statements = [
    env.DB.prepare(`
      INSERT INTO sales_orders (id, order_no, customer_id, status, currency, current_lines_json, expected_delivery_date, estimated_shipment_date, actual_shipment_date, production_status, incoterm, deposit_status, total_amount, quote_freight_amount, quote_insurance_amount, quote_freight_items, notes, quote_valid_days, quote_valid_until, quote_exchange_rate, quote_exchange_rate_date, created_by, created_at, updated_at)
      VALUES (?, ?, ?, 'quoted', ?, ?, ?, ?, ?, ?, ?, 'unpaid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      id, orderNo, body.customerId, currency, currentLinesJson,
      fulfillment.expectedDeliveryDate || null, fulfillment.estimatedShipmentDate || null, fulfillment.actualShipmentDate || null, fulfillment.productionStatus,
      String(body.incoterm || '').trim(), totalAmount,
      charges.oceanFreight > 0 ? charges.oceanFreight : null, charges.insurance > 0 ? charges.insurance : null,
      charges.items.length ? JSON.stringify(charges.items) : null,
      String(body.notes || '').trim(), quoteValidDays,
      quoteSnapshot.quoteValidUntil || null, quoteSnapshot.exchangeRate || null, quoteSnapshot.exchangeRateDate || null,
      auth.sub, now, now
    ),
    env.DB.prepare(`
      INSERT INTO documents (id, order_id, type, version, doc_no, snapshot_json, issued_by, issued_at)
      VALUES (?, ?, 'quote', 1, ?, ?, ?, ?)
    `).bind(docId, id, docNo, JSON.stringify(quoteSnapshot), auth.sub, now)
  ];

  for (const inquiry of inquiries) {
    const timeline = parseJson(inquiry.timeline_json, []);
    timeline.push({ at: now, type: 'quote', actorId: auth.sub, note: `Formal quote ${docNo} created and linked to ${orderNo}.` });
    // 流失的询盘重新报价后恢复为「已报价」，其余状态保持不变。
    const inquiryStatus = ['new', 'contacted', 'lost'].includes(inquiry.status) ? 'quoted' : inquiry.status;
    statements.push(
      env.DB.prepare('INSERT INTO sales_order_inquiries (order_id, inquiry_id, created_at) VALUES (?, ?, ?)')
        .bind(id, inquiry.id, now),
      env.DB.prepare('UPDATE inquiries SET status = ?, timeline_json = ?, updated_at = ? WHERE id = ?')
        .bind(inquiryStatus, JSON.stringify(timeline), now, inquiry.id),
      env.DB.prepare(`
        INSERT INTO activity_logs (id, type, actor_id, target_id, payload_json, created_at)
        VALUES (?, 'order.created_from_inquiry', ?, ?, ?, ?)
      `).bind(newId('log'), auth.sub, inquiry.id, JSON.stringify({ orderId: id, orderNo, docId, docNo }), now)
    );
  }

  await env.DB.batch(statements);

  const { results: docRows } = await env.DB.prepare('SELECT * FROM documents WHERE order_id = ? ORDER BY issued_at ASC').bind(id).all();
  const createdOrder = await getOrderWithInquiries(env, id);
  return json({ ok: true, item: { ...normalizeOrder(createdOrder), documents: (docRows || []).map(normalizeDocument) } }, { status: 201 });
}

async function handleAttachInquiryToOrder(request, env, auth, orderId) {
  const order = await getOrderWithInquiries(env, orderId);
  if (!order) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (order.status !== 'quoted') {
    return json({ ok: false, error: 'Only a quotation draft can accept another inquiry product.' }, { status: 409 });
  }

  const body = await readBody(request);
  const inquiryId = String(body.inquiryId || '').trim();
  if (!inquiryId) return json({ ok: false, error: 'inquiryId is required.' }, { status: 400 });
  const inquiry = await env.DB.prepare('SELECT id, customer_id, status, timeline_json FROM inquiries WHERE id = ?').bind(inquiryId).first();
  if (!inquiry) return json({ ok: false, error: 'Inquiry not found.' }, { status: 404 });
  if (inquiry.customer_id !== order.customer_id) {
    return json({ ok: false, error: 'The inquiry belongs to a different customer.' }, { status: 400 });
  }
  const existingLink = await env.DB.prepare('SELECT order_id FROM sales_order_inquiries WHERE inquiry_id = ?').bind(inquiryId).first();
  if (existingLink) {
    return json({ ok: false, error: 'This inquiry is already linked to a quotation.', orderId: existingLink.order_id }, { status: 409 });
  }

  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) return json({ ok: false, error: 'lines must be a non-empty array.' }, { status: 400 });
  for (const line of lines) {
    if (!hasText(line.productId) || !Number.isFinite(Number(line.qty)) || Number(line.qty) <= 0) {
      return json({ ok: false, error: 'Each line requires a product and positive quantity.' }, { status: 400 });
    }
  }

  const now = nowIso();
  const nextLines = [...parseJson(order.current_lines_json, []), ...lines];
  const timeline = parseJson(inquiry.timeline_json, []);
  timeline.push({ at: now, type: 'quote', actorId: auth.sub, note: `Product line added to formal quote ${order.order_no}.` });
  const inquiryStatus = ['new', 'contacted'].includes(inquiry.status) ? 'quoted' : inquiry.status;
  await env.DB.batch([
    env.DB.prepare('INSERT INTO sales_order_inquiries (order_id, inquiry_id, created_at) VALUES (?, ?, ?)')
      .bind(orderId, inquiryId, now),
    env.DB.prepare('UPDATE sales_orders SET current_lines_json = ?, total_amount = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(nextLines), computeTotal(nextLines), now, orderId),
    env.DB.prepare('UPDATE inquiries SET status = ?, timeline_json = ?, updated_at = ? WHERE id = ?')
      .bind(inquiryStatus, JSON.stringify(timeline), now, inquiryId),
    env.DB.prepare(`
      INSERT INTO activity_logs (id, type, actor_id, target_id, payload_json, created_at)
      VALUES (?, 'order.inquiry_attached', ?, ?, ?, ?)
    `).bind(newId('log'), auth.sub, inquiryId, JSON.stringify({ orderId, orderNo: order.order_no, lineCount: lines.length }), now)
  ]);
  return handleOrderDetail(env, orderId);
}

async function handleUpdateOrder(request, env, id) {
  const existing = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (['paid', 'closed', 'lost'].includes(existing.status)) {
    return json({ ok: false, error: `Cannot edit an order in "${existing.status}" status.` }, { status: 409 });
  }

  const body = await readBody(request);
  const nextLines = Array.isArray(body.lines) ? body.lines : parseJson(existing.current_lines_json, []);
  const nextIncoterm = typeof body.incoterm === 'string' ? body.incoterm.trim() : existing.incoterm;
  const nextNotes = typeof body.notes === 'string' ? body.notes.trim() : existing.notes;
  const orderCurrency = String(existing.currency || 'USD').trim().toUpperCase();
  const subtotal = computeTotal(nextLines);
  // 未提供时沿用已保存的报价费用明细，提供新值则按贸易条款+汇率重新换算。
  const charges = await computeQuoteCharges(env, {
    orderCurrency,
    incoterm: nextIncoterm,
    items: body.quoteFreightItems !== undefined ? body.quoteFreightItems : parseJson(existing.quote_freight_items, [])
  });
  const totalAmount = Math.round((subtotal + charges.transparent) * 100) / 100;
  // 报价有效期天数（仅报价草稿阶段可改，正整数）。
  const nextValidDays = body.quoteValidDays !== undefined && body.quoteValidDays !== null
    ? Number(body.quoteValidDays)
    : Number(existing.quote_valid_days ?? 30);
  const validDays = Number.isFinite(nextValidDays) && nextValidDays > 0 ? Math.round(nextValidDays) : 30;

  await env.DB.prepare(`
    UPDATE sales_orders
    SET current_lines_json = ?, incoterm = ?, notes = ?, total_amount = ?, quote_freight_amount = ?, quote_insurance_amount = ?, quote_freight_items = ?, quote_valid_days = ?, updated_at = ?
    WHERE id = ?
  `).bind(
    JSON.stringify(nextLines), nextIncoterm, nextNotes, totalAmount,
    charges.oceanFreight > 0 ? charges.oceanFreight : null, charges.insurance > 0 ? charges.insurance : null,
    charges.items.length ? JSON.stringify(charges.items) : null,
    validDays, nowIso(), id
  ).run();

  return handleOrderDetail(env, id);
}

// 贸易条款 → 卖方承担的费用项 key（'other' 始终卖方承担，可自由加）。
const INCOTERM_SELLER_FREIGHT = {
  EXW: [],
  FCA: ['trucking', 'customs_clearance'],
  FOB: ['trucking', 'customs_clearance', 'port_charges'],
  CFR: ['trucking', 'customs_clearance', 'port_charges', 'ocean_freight'],
  CIF: ['trucking', 'customs_clearance', 'port_charges', 'ocean_freight', 'insurance'],
  DAP: ['trucking', 'customs_clearance', 'port_charges', 'ocean_freight', 'insurance', 'destination_charges'],
  DDP: ['trucking', 'customs_clearance', 'port_charges', 'ocean_freight', 'insurance', 'destination_charges', 'duty']
};
const FREIGHT_ITEM_KEYS = ['trucking', 'customs_clearance', 'port_charges', 'ocean_freight', 'insurance', 'destination_charges', 'duty', 'other'];

function normalizeFreightItems(input) {
  if (!Array.isArray(input)) return [];
  const result = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.key || '').trim();
    if (!FREIGHT_ITEM_KEYS.includes(key)) continue;
    const amount = Number(item.amount);
    if (!Number.isFinite(amount) || amount < 0) continue;
    const currency = String(item.currency || '').trim().toUpperCase().slice(0, 3);
    result.push({ key, amount: Math.round(amount * 100) / 100, currency });
  }
  return result;
}

function normalizeShipping(input) {
  const value = input && typeof input === 'object' ? input : {};
  const dates = ['bookingDate', 'customsDate', 'actualShipmentDate'];
  if (dates.some((key) => value[key] && !/^\d{4}-\d{2}-\d{2}$/.test(String(value[key])))) return { error: '货代节点日期必须使用 YYYY-MM-DD。' };
  return {
    forwarder: String(value.forwarder || '').trim(),
    forwarderContact: String(value.forwarderContact || '').trim(),
    bookingNo: String(value.bookingNo || '').trim(),
    bookingDate: String(value.bookingDate || '').trim(),
    containerType: String(value.containerType || '').trim(),
    containerNo: String(value.containerNo || '').trim(),
    sealNo: String(value.sealNo || '').trim(),
    vesselVoyage: String(value.vesselVoyage || '').trim(),
    customsNo: String(value.customsNo || '').trim(),
    customsDate: String(value.customsDate || '').trim(),
    originPort: String(value.originPort || '').trim(),
    destinationPort: String(value.destinationPort || '').trim(),
    shippingMarks: String(value.shippingMarks || '').trim(),
    actualShipmentDate: String(value.actualShipmentDate || '').trim(),
    freightItems: normalizeFreightItems(value.freightItems),
    freightAmount: null,
    freightCurrency: '',
    freightRef: String(value.freightRef || '').trim(),
    forwarderNote: String(value.forwarderNote || '').trim()
  };
}

async function handleUpdateShipping(request, env, id) {
  const existing = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (['closed', 'lost'].includes(existing.status)) {
    return json({ ok: false, error: `Cannot edit logistics for an order in "${existing.status}" status.` }, { status: 409 });
  }
  const body = await readBody(request);
  const shipping = normalizeShipping(body.shipping);
  if (shipping.error) return json({ ok: false, error: shipping.error }, { status: 400 });
  // 汇总卖方承担的货代费用明细为订单币种，作为订单的实际运费基准。
  const incoterm = String(existing.incoterm || '').trim().toUpperCase();
  const sellerSet = new Set([...(INCOTERM_SELLER_FREIGHT[incoterm] || []), 'other']);
  const orderCurrency = String(existing.currency || '').trim().toUpperCase();
  const lockedRate = await getOrderQuoteExchangeRate(env, existing.id);
  let freightTotal = 0;
  for (const item of shipping.freightItems) {
    if (!sellerSet.has(item.key)) continue;
    const cur = String(item.currency || orderCurrency).trim().toUpperCase();
    if (cur === orderCurrency) { freightTotal += item.amount; continue; }
    let rate = null;
    if (lockedRate && orderCurrency !== 'CNY' && cur === 'CNY') rate = 1 / lockedRate.rate;
    if (!rate) {
      const r = await getLatestExchangeRate(env, cur, orderCurrency, nowIso().slice(0, 10));
      if (r) rate = r.rate;
    }
    if (rate) freightTotal += item.amount * rate;
  }
  shipping.freightAmount = freightTotal > 0 ? Math.round(freightTotal * 100) / 100 : null;
  shipping.freightCurrency = orderCurrency;
  const actualShipmentDate = shipping.actualShipmentDate || null;
  await env.DB.prepare('UPDATE sales_orders SET shipping_json = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(shipping), nowIso(), id).run();
  await env.DB.prepare('UPDATE sales_orders SET actual_shipment_date = ?, production_status = CASE WHEN ? IS NOT NULL THEN \'shipped\' ELSE production_status END, updated_at = ? WHERE id = ?')
    .bind(actualShipmentDate, actualShipmentDate, nowIso(), id).run();
  return handleOrderDetail(env, id);
}

async function handleUpdateFulfillment(request, env, id) {
  const existing = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (['closed', 'lost'].includes(existing.status)) {
    return json({ ok: false, error: `Cannot edit fulfillment for an order in "${existing.status}" status.` }, { status: 409 });
  }
  const body = await readBody(request);
  const fulfillment = readFulfillment(body, existing);
  if (fulfillment.error) return json({ ok: false, error: fulfillment.error }, { status: 400 });
  await env.DB.prepare(`
    UPDATE sales_orders
    SET expected_delivery_date = ?, estimated_shipment_date = ?, actual_shipment_date = ?, production_status = ?, updated_at = ?
    WHERE id = ?
  `).bind(
    fulfillment.expectedDeliveryDate || null, fulfillment.estimatedShipmentDate || null,
    fulfillment.actualShipmentDate || null, fulfillment.productionStatus, nowIso(), id
  ).run();
  return handleOrderDetail(env, id);
}

function normalizeFulfillmentTimeline(input) {
  const source = input && typeof input === 'object' ? input : {};
  const timeline = {};
  for (const node of FULFILLMENT_TIMELINE_NODES) {
    const item = source[node] && typeof source[node] === 'object' ? source[node] : {};
    const date = normalizeOptionalDate(item.date);
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: '履约节点日期必须使用 YYYY-MM-DD。' };
    timeline[node] = { date, note: String(item.note || '').trim().slice(0, 500) };
  }
  return timeline;
}

async function handleUpdateFulfillmentTimeline(request, env, id) {
  const existing = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (['closed', 'lost'].includes(existing.status)) {
    return json({ ok: false, error: `Cannot edit fulfillment timeline for an order in "${existing.status}" status.` }, { status: 409 });
  }
  const body = await readBody(request);
  const timeline = normalizeFulfillmentTimeline(body.timeline);
  if (timeline.error) return json({ ok: false, error: timeline.error }, { status: 400 });
  await env.DB.prepare('UPDATE sales_orders SET fulfillment_timeline_json = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(timeline), nowIso(), id).run();
  return handleOrderDetail(env, id);
}

// —— 报关材料清单 ——

// 生成/重置默认清单。force=true 时先清空再按模板重建。
async function handleResetCustomsChecklist(request, env, id) {
  const existing = await env.DB.prepare('SELECT id, status FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (['closed', 'lost'].includes(existing.status)) {
    return json({ ok: false, error: '已结案/已流失订单不可修改报关清单。' }, { status: 409 });
  }
  const body = await readBody(request).catch(() => ({}));
  const force = Boolean(body.force);
  if (force) {
    await env.DB.prepare('DELETE FROM order_customs_items WHERE order_id = ?').bind(id).run();
  }
  const items = await ensureCustomsTemplate(env, id);
  return json({ ok: true, items });
}

// 更新单项状态 / 备注，或新增自定义项。
async function handleUpdateCustomsItem(request, env, auth, id, itemId) {
  const existing = await env.DB.prepare('SELECT id, status FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (['closed', 'lost'].includes(existing.status)) {
    return json({ ok: false, error: '已结案/已流失订单不可修改报关清单。' }, { status: 409 });
  }
  const body = await readBody(request);
  const row = await env.DB.prepare('SELECT * FROM order_customs_items WHERE id = ? AND order_id = ?').bind(itemId, id).first();
  if (!row) return json({ ok: false, error: '报关材料项不存在。' }, { status: 404 });

  const nextStatus = body.status === undefined || body.status === null ? row.status : String(body.status).trim();
  if (!CUSTOMS_STATUSES.has(nextStatus)) return json({ ok: false, error: '无效的报关材料状态。' }, { status: 400 });
  const nextNote = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : row.note;
  const now = nowIso();
  // 状态变为 ready/submitted 时记录操作人与时间
  const checkedBy = nextStatus !== 'pending' ? (auth?.sub || row.checked_by) : (nextStatus === 'pending' ? null : row.checked_by);
  const checkedAt = nextStatus !== 'pending' ? now : (nextStatus === 'pending' ? null : row.checked_at);

  await env.DB.prepare(
    'UPDATE order_customs_items SET status = ?, note = ?, checked_by = ?, checked_at = ?, updated_at = ? WHERE id = ? AND order_id = ?'
  ).bind(nextStatus, nextNote, checkedBy, checkedAt, now, itemId, id).run();

  return json({ ok: true, item: normalizeCustomsItem(await env.DB.prepare('SELECT * FROM order_customs_items WHERE id = ?').bind(itemId).first()) });
}

// 新增自定义材料项。
async function handleCreateCustomsItem(request, env, auth, id) {
  const existing = await env.DB.prepare('SELECT id, status FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (['closed', 'lost'].includes(existing.status)) {
    return json({ ok: false, error: '已结案/已流失订单不可修改报关清单。' }, { status: 409 });
  }
  const body = await readBody(request);
  const label = String(body.label || '').trim();
  if (!label) return json({ ok: false, error: '材料名称不能为空。' }, { status: 400 });
  const itemKey = String(body.itemKey || `custom_${Date.now()}`).trim();
  const now = nowIso();
  const { results } = await env.DB.prepare('SELECT COALESCE(MAX(sort_order), -1) AS maxSort FROM order_customs_items WHERE order_id = ?').bind(id).all();
  const sortOrder = Number(results?.[0]?.maxSort ?? -1) + 1;
  const itemId = newId('cst');
  await env.DB.prepare(
    'INSERT INTO order_customs_items (id, order_id, item_key, label, status, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(itemId, id, itemKey, label, 'pending', sortOrder, now, now).run();
  return json({ ok: true, item: normalizeCustomsItem(await env.DB.prepare('SELECT * FROM order_customs_items WHERE id = ?').bind(itemId).first()) });
}

// 选择该报关材料关联的单据版本（doc_id 指向 documents.id；传空清除选择）。
async function handleLinkCustomsDoc(request, env, id, itemId) {
  const existing = await env.DB.prepare('SELECT id, status FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (['closed', 'lost'].includes(existing.status)) {
    return json({ ok: false, error: '已结案/已流失订单不可修改报关清单。' }, { status: 409 });
  }
  const row = await env.DB.prepare('SELECT * FROM order_customs_items WHERE id = ? AND order_id = ?').bind(itemId, id).first();
  if (!row) return json({ ok: false, error: '报关材料项不存在。' }, { status: 404 });

  const body = await readBody(request);
  const docId = typeof body.docId === 'string' ? body.docId.trim() : '';
  // 若指定了 docId，校验该单据确实属于本订单、为有效状态且已发送给客户。
  if (docId) {
    const doc = await env.DB.prepare("SELECT id, status, mail_status FROM documents WHERE id = ? AND order_id = ?").bind(docId, id).first();
    if (!doc || doc.status !== 'active') return json({ ok: false, error: '所选单据版本无效。' }, { status: 400 });
    if (!['sent', 'accepted'].includes(doc.mail_status)) return json({ ok: false, error: '只能关联已发送给客户的单据版本。' }, { status: 400 });
  }
  await env.DB.prepare('UPDATE order_customs_items SET doc_id = ?, updated_at = ? WHERE id = ? AND order_id = ?')
    .bind(docId || null, nowIso(), itemId, id).run();
  return json({ ok: true });
}

// 删除自定义材料项（仅允许删除非模板项，避免误删核心清单）。
async function handleDeleteCustomsItem(request, env, id, itemId) {
  const existing = await env.DB.prepare('SELECT id, status FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (['closed', 'lost'].includes(existing.status)) {
    return json({ ok: false, error: '已结案/已流失订单不可修改报关清单。' }, { status: 409 });
  }
  const row = await env.DB.prepare('SELECT * FROM order_customs_items WHERE id = ? AND order_id = ?').bind(itemId, id).first();
  if (!row) return json({ ok: false, error: '报关材料项不存在。' }, { status: 404 });
  await env.DB.prepare('DELETE FROM order_customs_items WHERE id = ? AND order_id = ?').bind(itemId, id).run();
  return json({ ok: true });
}

async function handleTransition(request, env, auth, id) {
  const existing = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(id).first();
  if (!existing) return json({ ok: false, error: 'Order not found.' }, { status: 404 });

  const body = await readBody(request);
  const action = String(body.action || '').trim();
  const rule = ACTION_RULES[action];
  if (!rule) return json({ ok: false, error: `Unknown action "${action}".` }, { status: 400 });
  if (!rule.allowedFrom.includes(existing.status)) {
    return json({ ok: false, error: `Action "${action}" is not allowed from status "${existing.status}".` }, { status: 409 });
  }

  const now = nowIso();
  if (rule.depositStatus) {
    await env.DB.prepare('UPDATE sales_orders SET status = ?, deposit_status = ?, updated_at = ? WHERE id = ?')
      .bind(rule.nextStatus, rule.depositStatus, now, id).run();
  } else {
    await env.DB.prepare('UPDATE sales_orders SET status = ?, updated_at = ? WHERE id = ?')
      .bind(rule.nextStatus, now, id).run();
  }

  if (action === 'mark_lost') {
    await cascadeLostToInquiries(env, auth, id, existing.order_no, now);
  }

  return handleOrderDetail(env, id);
}

async function cascadeLostToInquiries(env, auth, orderId, orderNo, now) {
  const { results: links } = await env.DB.prepare(`
    SELECT inquiries.id, inquiries.status, inquiries.timeline_json
    FROM sales_order_inquiries
    JOIN inquiries ON inquiries.id = sales_order_inquiries.inquiry_id
    WHERE sales_order_inquiries.order_id = ?
  `).bind(orderId).all();

  const statements = [];
  for (const row of links || []) {
    if (row.status === 'won' || row.status === 'lost') continue;
    const timeline = parseJson(row.timeline_json, []);
    timeline.push({ at: now, type: 'lost', actorId: auth.sub, note: `Marked lost because linked order ${orderNo} was lost.` });
    statements.push(
      env.DB.prepare('UPDATE inquiries SET status = ?, timeline_json = ?, updated_at = ? WHERE id = ?')
        .bind('lost', JSON.stringify(timeline), now, row.id),
      env.DB.prepare('INSERT INTO activity_logs (id, type, actor_id, target_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(newId('log'), 'inquiry.lost_cascaded', auth.sub, row.id, JSON.stringify({ orderId, orderNo }), now)
    );
  }

  if (statements.length) await env.DB.batch(statements);
}

async function handleCreatePayment(request, env, auth, orderId) {
  const order = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(orderId).first();
  if (!order) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (!['confirmed', 'packing_ready', 'invoiced', 'paid'].includes(order.status)) {
    return json({ ok: false, error: 'Confirm the order before recording payment.' }, { status: 409 });
  }
  const body = await readBody(request);
  const type = String(body.type || '').trim();
  const amount = Number(body.amount);
  const receivedAt = String(body.receivedAt || '').trim();
  if (!['deposit', 'balance', 'full'].includes(type)) return json({ ok: false, error: 'Invalid payment type.' }, { status: 400 });
  if (!Number.isFinite(amount) || amount <= 0) return json({ ok: false, error: 'Payment amount must be greater than zero.' }, { status: 400 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(receivedAt)) return json({ ok: false, error: 'Received date is required.' }, { status: 400 });

  const paidRow = await env.DB.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE order_id = ?').bind(orderId).first();
  const paidBefore = Number(paidRow?.total || 0);
  if (paidBefore + amount > Number(order.total_amount || 0) + 0.0001) {
    return json({ ok: false, error: 'Payment amount exceeds the order total.' }, { status: 409 });
  }
  const now = nowIso();
  const receivedTotal = paidBefore + amount;
  const isFullyPaid = receivedTotal + 0.0001 >= Number(order.total_amount || 0);
  const nextStatus = isFullyPaid && order.status === 'invoiced' ? 'paid' : order.status;
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO payments (id, order_id, payment_type, amount, currency, received_at, reference_no, note, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(newId('pay'), orderId, type, amount, order.currency, receivedAt, String(body.referenceNo || '').trim(), String(body.note || '').trim(), auth.sub, now),
    env.DB.prepare('UPDATE sales_orders SET status = ?, deposit_status = ?, updated_at = ? WHERE id = ?')
      .bind(nextStatus, isFullyPaid ? 'paid' : 'partial', now, orderId)
  ]);
  return handleOrderDetail(env, orderId);
}

async function handleLockFinancials(request, env, auth, orderId) {
  const order = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(orderId).first();
  if (!order) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  if (!['paid', 'closed'].includes(order.status)) {
    return json({ ok: false, error: '请在订单收清后再锁定实际成本与费用。' }, { status: 409 });
  }
  if (order.financial_locked_at) return json({ ok: false, error: '该订单的实际成本与费用已锁定。' }, { status: 409 });
  const body = await readBody(request);
  const actualProductCost = Number(body.actualProductCost);
  const actualFreight = Number(body.actualFreight || 0);
  const bankFee = Number(body.bankFee || 0);
  const otherFee = Number(body.otherFee || 0);
  const values = [actualProductCost, actualFreight, bankFee, otherFee];
  if (values.some((value) => !Number.isFinite(value) || value < 0)) {
    return json({ ok: false, error: '实际成本、运费和费用必须是大于或等于 0 的数字。' }, { status: 400 });
  }
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(`
      UPDATE sales_orders
      SET actual_product_cost = ?, actual_freight = ?, bank_fee = ?, other_fee = ?, financial_currency = ?, financial_note = ?, financial_locked_at = ?, financial_locked_by = ?, updated_at = ?
      WHERE id = ?
    `).bind(actualProductCost, actualFreight, bankFee, otherFee, order.currency, String(body.note || '').trim(), now, auth.sub, now, orderId),
    env.DB.prepare('INSERT INTO activity_logs (id, type, actor_id, target_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(newId('log'), 'order.financials_locked', auth.sub, orderId, JSON.stringify({
        orderNo: order.order_no, actualProductCost, actualFreight, bankFee, otherFee, currency: order.currency, note: String(body.note || '').trim()
      }), now)
  ]);
  return handleOrderDetail(env, orderId);
}

async function handleListDocuments(env, orderId) {
  const order = await env.DB.prepare('SELECT id FROM sales_orders WHERE id = ?').bind(orderId).first();
  if (!order) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  const { results } = await env.DB.prepare('SELECT * FROM documents WHERE order_id = ? ORDER BY issued_at ASC').bind(orderId).all();
  return json({ ok: true, items: (results || []).map(normalizeDocument) });
}

async function handleDocumentDetail(env, orderId, docId) {
  const row = await env.DB.prepare('SELECT * FROM documents WHERE id = ? AND order_id = ?').bind(docId, orderId).first();
  if (!row) return json({ ok: false, error: 'Document not found.' }, { status: 404 });
  return json({ ok: true, item: normalizeDocument(row) });
}

// Print-friendly HTML for a single document snapshot — the v1 "PDF" path
// (browser Print to PDF), since Workers has no filesystem/Puppeteer. Shares
// the Calculation Engine's computeCbm for packing lists rather than
// re-deriving cartons/CBM here.
async function handleRenderDocument(env, orderId, docId) {
  const order = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(orderId).first();
  if (!order) return new Response('Order not found.', { status: 404 });
  const docRow = await env.DB.prepare('SELECT * FROM documents WHERE id = ? AND order_id = ?').bind(docId, orderId).first();
  if (!docRow) return new Response('Document not found.', { status: 404 });
  const doc = normalizeDocument(docRow);

  const renderData = await buildDocumentRenderData(env, order, doc);

  const html = renderDocumentHtml({
    order: normalizeOrder(order),
    doc,
    ...renderData
  });

  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

async function handleSendDocument(env, auth, orderId, docId) {
  const order = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(orderId).first();
  if (!order) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  const docRow = await env.DB.prepare('SELECT * FROM documents WHERE id = ? AND order_id = ?').bind(docId, orderId).first();
  if (!docRow) return json({ ok: false, error: 'Document not found.' }, { status: 404 });
  const doc = normalizeDocument(docRow);
  if (doc.status === 'voided') return json({ ok: false, error: '已作废单据不可发送邮件。' }, { status: 409 });
  if (doc.mailStatus === 'sending') return json({ ok: false, error: '该单据正在发送中，请稍后刷新查看结果。' }, { status: 409 });
  const renderData = await buildDocumentRenderData(env, order, doc);
  const recipient = String(renderData.customer?.email || '').trim();
  if (!recipient) return json({ ok: false, error: 'Customer email is missing. Update the customer profile before sending.' }, { status: 409 });
  const html = renderDocumentHtml({
    order: normalizeOrder(order), doc,
    ...renderData
  });
  const label = { quote: 'Quotation', pi: 'Proforma Invoice', packing_list: 'Packing List', invoice: 'Commercial Invoice' }[doc.type] || 'Document';
  const attemptAt = nowIso();
  await env.DB.prepare('UPDATE documents SET mail_to = ?, mail_status = ?, mail_attempted_at = ?, mail_error = ? WHERE id = ?')
    .bind(recipient, 'sending', attemptAt, null, docId)
    .run();
  const result = await sendEmailViaResend(env, {
    to: recipient,
    subject: `[GreenSmart] ${label} ${doc.docNo}`,
    text: `Dear ${renderData.customer?.name || 'Customer'},\n\nPlease find ${label} ${doc.docNo} below.\n\nBest regards,\nGreenSmart`,
    html
  });
  const now = nowIso();
  const status = result.ok ? 'accepted' : 'failed';
  await env.DB.batch([
    env.DB.prepare('UPDATE documents SET mail_to = ?, mail_status = ?, mail_sent_at = ?, mail_attempted_at = ?, mail_error = ?, mail_message_id = ? WHERE id = ?')
      .bind(recipient, status, result.ok ? now : doc.mailSentAt, now, result.ok ? null : (result.error || '邮件服务未接受本次发送。'), result.id || null, docId),
    env.DB.prepare('INSERT INTO activity_logs (id, type, actor_id, target_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(newId('log'), 'mail.document_send', auth.sub, docId, JSON.stringify({
        id: result.id || null, ok: result.ok, error: result.error || null, recipient,
        orderId, orderNo: order.order_no, docId, docNo: doc.docNo, documentType: doc.type
      }), now)
  ]);
  if (!result.ok) return json({ ok: false, error: result.error || 'Document email was not accepted.' }, { status: 502 });
  const updated = await env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(docId).first();
  return json({ ok: true, item: normalizeDocument(updated) });
}

// Documents are never deleted: the number and snapshot remain auditable.
// Only documents that have not reached the customer can be voided.
async function handleVoidDocument(request, env, auth, orderId, docId) {
  const order = await env.DB.prepare('SELECT id, order_no FROM sales_orders WHERE id = ?').bind(orderId).first();
  if (!order) return json({ ok: false, error: 'Order not found.' }, { status: 404 });
  const row = await env.DB.prepare('SELECT * FROM documents WHERE id = ? AND order_id = ?').bind(docId, orderId).first();
  if (!row) return json({ ok: false, error: 'Document not found.' }, { status: 404 });
  const doc = normalizeDocument(row);
  if (doc.status === 'voided') return json({ ok: false, error: '该单据已作废。' }, { status: 409 });
  if (['sent', 'accepted'].includes(doc.mailStatus)) {
    return json({ ok: false, error: '该单据已发送给客户，不能直接作废。请出具修订版本并与客户确认。' }, { status: 409 });
  }
  const body = await readBody(request);
  const reason = String(body.reason || '').trim();
  if (!reason) return json({ ok: false, error: '请填写作废原因。' }, { status: 400 });
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare('UPDATE documents SET status = ?, voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?')
      .bind('voided', now, auth.sub, reason, docId),
    env.DB.prepare('INSERT INTO activity_logs (id, type, actor_id, target_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(newId('log'), 'document.voided', auth.sub, docId, JSON.stringify({
        orderId, orderNo: order.order_no, docId, docNo: doc.docNo, documentType: doc.type, reason
      }), now)
  ]);
  const updated = await env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(docId).first();
  return json({ ok: true, item: normalizeDocument(updated) });
}

// The core Document-snapshot operation: freeze the order's current lines
// into an immutable record, auto-advance the order's status per
// DOCUMENT_RULES, and compute the next version/doc number.
async function handleIssueDocument(request, env, auth, orderId) {
  const order = await env.DB.prepare('SELECT * FROM sales_orders WHERE id = ?').bind(orderId).first();
  if (!order) return json({ ok: false, error: 'Order not found.' }, { status: 404 });

  const body = await readBody(request);
  const type = String(body.type || '').trim();
  const rule = DOCUMENT_RULES[type];
  if (!rule) return json({ ok: false, error: `Unknown document type "${type}".` }, { status: 400 });
  if (!rule.allowedFrom.includes(order.status)) {
    return json({ ok: false, error: `Cannot issue "${type}" while order status is "${order.status}".` }, { status: 409 });
  }

  const { results: existingOfType } = await env.DB.prepare(
    'SELECT version FROM documents WHERE order_id = ? AND type = ? ORDER BY version DESC LIMIT 1'
  ).bind(orderId, type).all();
  const version = (existingOfType?.[0]?.version || 0) + 1;

  const lines = parseJson(order.current_lines_json, []);
  const customer = await env.DB.prepare('SELECT * FROM customers WHERE id = ?').bind(order.customer_id).first();
  const snapshot = await buildDocumentSnapshot(env, {
    order,
    customer,
    type,
    lines,
    notes: String(body.note || '')
  });

  const now = nowIso();
  const dateStr = now.slice(0, 10);
  const docSeq = await nextDocumentSequence(env, type, dateStr);
  const docNo = `${DOC_NO_PREFIX[type]}-${dateStr.replace(/-/g, '')}-${String(docSeq).padStart(4, '0')}`;

  const docId = newId('doc');
  // 价格型单据（quote/pi）出具时，把有效期与汇率锁回订单，供后台偏离监控。
  const isPriceDoc = type === 'quote' || type === 'pi';
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO documents (id, order_id, type, version, doc_no, snapshot_json, issued_by, issued_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(docId, orderId, type, version, docNo, JSON.stringify(snapshot), auth.sub, now),
    env.DB.prepare(isPriceDoc
      ? 'UPDATE sales_orders SET status = ?, quote_valid_until = ?, quote_exchange_rate = ?, quote_exchange_rate_date = ?, updated_at = ? WHERE id = ?'
      : 'UPDATE sales_orders SET status = ?, updated_at = ? WHERE id = ?')
      .bind(...(isPriceDoc
        ? [rule.nextStatus, snapshot.quoteValidUntil || null, snapshot.exchangeRate || null, snapshot.exchangeRateDate || null, now, orderId]
        : [rule.nextStatus, now, orderId]))
  ]);

  const created = await env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(docId).first();
  return json({ ok: true, item: normalizeDocument(created) }, { status: 201 });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (!env.DB) {
    return json({ ok: false, error: 'D1 binding DB is not configured.' }, { status: 500 });
  }

  const authResult = await requireAuth(request, env, ['admin', 'sales']);
  if (authResult.response) return authResult.response;
  const auth = authResult.auth;

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/api/orders' && request.method === 'GET') return handleListOrders(request, env);
  if (path === '/api/orders' && request.method === 'POST') return handleCreateOrder(request, env, auth);

  const transitionMatch = path.match(/^\/api\/orders\/([^/]+)\/transition$/);
  if (transitionMatch && request.method === 'POST') {
    return handleTransition(request, env, auth, decodeURIComponent(transitionMatch[1]));
  }

  const paymentCollectionMatch = path.match(/^\/api\/orders\/([^/]+)\/payments$/);
  if (paymentCollectionMatch && request.method === 'POST') {
    return handleCreatePayment(request, env, auth, decodeURIComponent(paymentCollectionMatch[1]));
  }

  const financialLockMatch = path.match(/^\/api\/orders\/([^/]+)\/financials\/lock$/);
  if (financialLockMatch && request.method === 'POST') {
    return handleLockFinancials(request, env, auth, decodeURIComponent(financialLockMatch[1]));
  }

  const shippingMatch = path.match(/^\/api\/orders\/([^/]+)\/shipping$/);
  if (shippingMatch && request.method === 'POST') {
    return handleUpdateShipping(request, env, decodeURIComponent(shippingMatch[1]));
  }

  const fulfillmentMatch = path.match(/^\/api\/orders\/([^/]+)\/fulfillment$/);
  if (fulfillmentMatch && request.method === 'POST') {
    return handleUpdateFulfillment(request, env, decodeURIComponent(fulfillmentMatch[1]));
  }

  const fulfillmentTimelineMatch = path.match(/^\/api\/orders\/([^/]+)\/fulfillment-timeline$/);
  if (fulfillmentTimelineMatch && request.method === 'POST') {
    return handleUpdateFulfillmentTimeline(request, env, decodeURIComponent(fulfillmentTimelineMatch[1]));
  }

  const inquiryCollectionMatch = path.match(/^\/api\/orders\/([^/]+)\/inquiries$/);
  if (inquiryCollectionMatch && request.method === 'POST') {
    return handleAttachInquiryToOrder(request, env, auth, decodeURIComponent(inquiryCollectionMatch[1]));
  }

  const customsChecklistMatch = path.match(/^\/api\/orders\/([^/]+)\/customs$/);
  if (customsChecklistMatch && request.method === 'POST') {
    return handleResetCustomsChecklist(request, env, decodeURIComponent(customsChecklistMatch[1]));
  }

  const customsItemCollectionMatch = path.match(/^\/api\/orders\/([^/]+)\/customs\/items$/);
  if (customsItemCollectionMatch && request.method === 'POST') {
    return handleCreateCustomsItem(request, env, auth, decodeURIComponent(customsItemCollectionMatch[1]));
  }

  const customsItemMatch = path.match(/^\/api\/orders\/([^/]+)\/customs\/items\/([^/]+)$/);
  if (customsItemMatch) {
    const orderId = decodeURIComponent(customsItemMatch[1]);
    const itemId = decodeURIComponent(customsItemMatch[2]);
    if (request.method === 'PATCH') return handleUpdateCustomsItem(request, env, auth, orderId, itemId);
    if (request.method === 'DELETE') return handleDeleteCustomsItem(request, env, orderId, itemId);
  }

  const customsDocLinkMatch = path.match(/^\/api\/orders\/([^/]+)\/customs\/items\/([^/]+)\/link$/);
  if (customsDocLinkMatch && request.method === 'POST') {
    return handleLinkCustomsDoc(request, env, decodeURIComponent(customsDocLinkMatch[1]), decodeURIComponent(customsDocLinkMatch[2]));
  }

  const docCollectionMatch = path.match(/^\/api\/orders\/([^/]+)\/documents$/);
  if (docCollectionMatch) {
    const orderId = decodeURIComponent(docCollectionMatch[1]);
    if (request.method === 'GET') return handleListDocuments(env, orderId);
    if (request.method === 'POST') return handleIssueDocument(request, env, auth, orderId);
  }

  const docItemMatch = path.match(/^\/api\/orders\/([^/]+)\/documents\/([^/]+)$/);
  if (docItemMatch && request.method === 'GET') {
    return handleDocumentDetail(env, decodeURIComponent(docItemMatch[1]), decodeURIComponent(docItemMatch[2]));
  }

  const docRenderMatch = path.match(/^\/api\/orders\/([^/]+)\/documents\/([^/]+)\/render$/);
  if (docRenderMatch && request.method === 'GET') {
    return handleRenderDocument(env, decodeURIComponent(docRenderMatch[1]), decodeURIComponent(docRenderMatch[2]));
  }

  const docSendMatch = path.match(/^\/api\/orders\/([^/]+)\/documents\/([^/]+)\/send$/);
  if (docSendMatch && request.method === 'POST') {
    return handleSendDocument(env, auth, decodeURIComponent(docSendMatch[1]), decodeURIComponent(docSendMatch[2]));
  }

  const docVoidMatch = path.match(/^\/api\/orders\/([^/]+)\/documents\/([^/]+)\/void$/);
  if (docVoidMatch && request.method === 'POST') {
    return handleVoidDocument(request, env, auth, decodeURIComponent(docVoidMatch[1]), decodeURIComponent(docVoidMatch[2]));
  }

  const detailMatch = path.match(/^\/api\/orders\/([^/]+)$/);
  if (detailMatch) {
    const id = decodeURIComponent(detailMatch[1]);
    if (request.method === 'GET') return handleOrderDetail(env, id);
    if (request.method === 'PATCH') return handleUpdateOrder(request, env, id);
  }

  return json({ ok: false, error: 'Not found.' }, { status: 404 });
}
