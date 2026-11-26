// Renders a Document snapshot (quote/pi/packing_list/invoice) as a
// print-friendly HTML page. No PDF library is used — Cloudflare Workers has
// no filesystem/browser sandbox for Puppeteer-style rendering, so the v1
// path is: clean HTML + the browser's own "Print to PDF". One template
// shared across all 4 document types (a `type` switch inside), per the
// original DocumentRenderer design — not four separate implementations.
const DOC_TITLE = {
  quote: 'QUOTATION',
  pi: 'PROFORMA INVOICE',
  packing_list: 'PACKING LIST',
  invoice: 'COMMERCIAL INVOICE'
};

const DOC_SUBTITLE = {
  quote: '报价单',
  pi: '形式发票',
  packing_list: '装箱单',
  invoice: '商业发票'
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmt(value) {
  return Number(value ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// --- Amount in words (English only) -------------------------------------
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const SCALES = ['', 'Thousand', 'Million', 'Billion', 'Trillion'];
const CURRENCY_NAMES = {
  USD: 'US Dollars',
  CNY: 'Chinese Yuan',
  EUR: 'Euros',
  GBP: 'Pounds Sterling',
  THB: 'Thai Baht',
  VND: 'Vietnamese Dong',
  IDR: 'Indonesian Rupiah'
};

function threeDigitsToWords(num) {
  let words = '';
  const hundreds = Math.floor(num / 100);
  const rest = num % 100;
  if (hundreds) words += `${ONES[hundreds]} Hundred`;
  if (rest) {
    if (words) words += ' ';
    if (rest < 20) words += ONES[rest];
    else {
      words += TENS[Math.floor(rest / 10)];
      if (rest % 10) words += `-${ONES[rest % 10]}`;
    }
  }
  return words;
}

function centsToWords(cents) {
  if (!cents) return '';
  if (cents < 20) return ONES[cents];
  return TENS[Math.floor(cents / 10)] + (cents % 10 ? `-${ONES[cents % 10]}` : '');
}

function amountInWords(amount, currency = 'USD') {
  const n = Math.round(Number(amount ?? 0) * 100);
  if (!Number.isFinite(n) || n < 0) return '';
  const whole = Math.floor(n / 100);
  const cents = n % 100;
  let wholeWords;
  if (whole === 0) {
    wholeWords = 'Zero';
  } else {
    const parts = [];
    let value = whole;
    let scaleIndex = 0;
    while (value > 0) {
      const chunk = value % 1000;
      if (chunk) parts.unshift(`${threeDigitsToWords(chunk)}${SCALES[scaleIndex] ? ` ${SCALES[scaleIndex]}` : ''}`);
      value = Math.floor(value / 1000);
      scaleIndex += 1;
    }
    wholeWords = parts.join(' ');
  }
  const currencyName = CURRENCY_NAMES[String(currency).toUpperCase()] || 'US Dollars';
  let result = `${wholeWords} ${currencyName}`;
  if (cents) result += ` and ${centsToWords(cents)} Cents`;
  return `${result} Only`;
}

function baseStyles() {
  return `
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, sans-serif; color: #1a1a1a; margin: 0; padding: 28px; font-size: 13px; background: #ececec; }
    .sheet { max-width: 800px; margin: 0 auto; background: #fff; border: 1.5px solid #333; padding: 30px 32px; }
    .zh { color: #2E7D32; font-weight: 400; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2.5px solid #2E7D32; padding-bottom: 14px; margin-bottom: 18px; }
    .company-name { font-size: 22px; font-weight: 700; color: #2E7D32; margin: 0 0 4px; }
    .muted { color: #555; line-height: 1.55; }
    .doc-title { font-size: 26px; font-weight: 700; text-align: right; margin: 0 0 4px; letter-spacing: 2px; color: #2E7D32; }
    .doc-subtitle { text-align: right; font-size: 14px; color: #2E7D32; margin: 0 0 10px; letter-spacing: 3px; }
    .doc-meta { text-align: right; font-size: 12px; color: #555; line-height: 1.6; }
    .welcome { border: 1px solid #cfe3d0; background: #f4faf4; border-radius: 4px; padding: 10px 14px; margin-bottom: 16px; font-size: 13px; line-height: 1.6; }
    .welcome .zh { display: block; margin-top: 2px; }
    .parties { display: flex; justify-content: space-between; gap: 18px; margin-bottom: 18px; }
    .party-box { flex: 1; border: 1px solid #2E7D32; }
    .party-head { background: #2E7D32; color: #fff; padding: 6px 12px; font-size: 12px; font-weight: 700; letter-spacing: 0.5px; text-transform: uppercase; }
    .party-head .zh { color: #d7ecd8; text-transform: none; letter-spacing: 2px; margin-left: 6px; }
    .party-body { padding: 10px 12px; font-size: 12.5px; line-height: 1.6; }
    table.lines { width: 100%; border-collapse: collapse; margin-bottom: 16px; }
    table.lines th, table.lines td { border: 1px solid #c8d6c8; padding: 7px 9px; font-size: 12.5px; text-align: left; vertical-align: top; }
    table.lines th { background: #dcefd8; color: #1e5a2e; font-weight: 700; }
    table.lines th .zh { display: block; font-weight: 400; font-size: 11px; margin-top: 1px; }
    table.lines td.num, table.lines th.num { text-align: right; }
    .totals { display: flex; justify-content: flex-end; gap: 16px; margin-bottom: 18px; align-items: flex-start; }
    .words-box { flex: 1; border: 1px solid #2E7D32; background: #eef7ee; padding: 10px 12px; font-size: 12.5px; line-height: 1.6; }
    .words-box .zh { display: block; margin-bottom: 4px; font-weight: 700; }
    .totals table { border-collapse: collapse; min-width: 280px; }
    .totals td { padding: 5px 12px; font-size: 13px; }
    .totals td:last-child { text-align: right; }
    .totals tr.grand td { font-weight: 700; font-size: 15px; background: #dcefd8; border-top: 2px solid #2E7D32; color: #1e5a2e; }
    .section-box { border: 1px solid #2E7D32; margin-bottom: 14px; }
    .section-head { background: #2E7D32; color: #fff; padding: 5px 12px; font-size: 12px; font-weight: 700; letter-spacing: 0.5px; }
    .section-head .zh { color: #d7ecd8; letter-spacing: 2px; margin-left: 6px; font-weight: 400; }
    .section-body { padding: 10px 12px; }
    .terms-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 18px; }
    .terms-grid div { min-width: 0; line-height: 1.5; }
    .terms-grid strong { color: #1e5a2e; }
    .terms-table { width: 100%; border-collapse: collapse; }
    .terms-table td { border: 1px solid #c8d6c8; padding: 6px 10px; font-size: 12.5px; vertical-align: top; line-height: 1.5; }
    .terms-table td.term-label { width: 42%; background: #eef7ee; color: #1e5a2e; font-weight: 700; }
    .terms-table td.term-label .zh { display: block; font-weight: 400; font-size: 11px; }
    .remarks-list { margin: 0; padding-left: 20px; }
    .remarks-list li { margin-bottom: 6px; line-height: 1.6; }
    .remarks-list .zh { display: block; }
    .footer { margin-top: 36px; display: flex; justify-content: space-between; }
    .sign-box { width: 220px; border-top: 1px solid #999; margin-top: 50px; text-align: center; font-size: 12px; color: #555; padding-top: 6px; }
    .warning { color: #b45309; font-size: 12px; }
    .note-red { color: #D32F2F; font-size: 11.5px; margin-top: 8px; line-height: 1.5; }
    .void-banner { border: 2px solid #dc2626; color: #b91c1c; background: #fef2f2; padding: 10px 14px; margin: 0 0 18px; font-weight: 700; font-size: 16px; text-align: center; }
    .void-banner small { display: block; margin-top: 5px; font-size: 12px; font-weight: 400; color: #7f1d1d; }
    @media print {
      body { padding: 0; background: #fff; }
      .sheet { border: none; padding: 0; max-width: none; }
    }
  `;
}

function renderPartyBlock(company, customer) {
  return `
    <div class="parties">
      <div class="party-box">
        <div class="party-head">From (Seller)<span class="zh">供方 (卖方)</span></div>
        <div class="party-body">
          <strong>${escapeHtml(company.name)}</strong><br>
          ${company.legalName ? `${escapeHtml(company.legalName)}<br>` : ''}
          ${company.addressLines.map((line) => escapeHtml(line)).join('<br>')}
          ${company.addressLines.length ? '<br>' : ''}
          ${company.email ? `Email: ${escapeHtml(company.email)}<br>` : ''}
          ${company.phone ? `Tel: ${escapeHtml(company.phone)}<br>` : ''}
          ${company.registrationNo ? `Registration No: ${escapeHtml(company.registrationNo)}<br>` : ''}
          ${company.taxId ? `Tax ID: ${escapeHtml(company.taxId)}<br>` : ''}
          ${company.exportId ? `Export ID: ${escapeHtml(company.exportId)}<br>` : ''}
          ${company.website ? `${escapeHtml(company.website)}` : ''}
        </div>
      </div>
      <div class="party-box">
        <div class="party-head">To (Buyer)<span class="zh">需方 (买方)</span></div>
        <div class="party-body">
          <strong>${escapeHtml(customer?.name || '-')}</strong><br>
          ${customer?.company ? `${escapeHtml(customer.company)}<br>` : ''}
          ${customer?.country ? `${escapeHtml(customer.country)}<br>` : ''}
          ${customer?.email ? `Email: ${escapeHtml(customer.email)}<br>` : ''}
          ${customer?.phone ? `Tel: ${escapeHtml(customer.phone)}<br>` : ''}
          ${customer?.shippingAddress ? `Address: ${escapeHtml(customer.shippingAddress)}<br>` : ''}
          ${customer?.billingAddress ? `Billing: ${escapeHtml(customer.billingAddress)}<br>` : ''}
          ${customer?.importerName ? `Importer: ${escapeHtml(customer.importerName)}${customer.importerId ? ` (${escapeHtml(customer.importerId)})` : ''}<br>` : ''}
          ${customer?.consigneeName ? `Consignee: ${escapeHtml(customer.consigneeName)}<br>` : ''}
          ${customer?.notifyPartyName ? `Notify Party: ${escapeHtml(customer.notifyPartyName)}<br>` : ''}
        </div>
      </div>
    </div>
  `;
}

function productForLine(line, productMap) {
  return line?.product || productMap.get(line?.productId) || {};
}

function renderPricingTable(lines, productMap, currency) {
  const showTradeFields = lines.some((line) => {
    const product = productForLine(line, productMap);
    return product?.hsCode || product?.originCountry;
  });
  const showSpec = lines.some((line) => String(line.spec || '').trim());
  const rows = lines.map((line) => {
    const product = productForLine(line, productMap);
    const qty = Number(line.qty) || 0;
    const unitPrice = Number(line.unitPrice) || 0;
    const lineTotal = qty * unitPrice;
    return `<tr>
      <td>${escapeHtml(product?.sku || line.productId)}</td>
      <td>${escapeHtml(product?.name || '-')}</td>
      ${showSpec ? `<td>${escapeHtml(line.spec || '-')}</td>` : ''}
      ${showTradeFields ? `<td>${escapeHtml(product?.hsCode || '-')}</td><td>${escapeHtml(product?.originCountry || '-')}</td>` : ''}
      <td class="num">${qty.toLocaleString('en-US')}</td>
      <td class="num">${fmt(unitPrice)}</td>
      <td class="num">${fmt(lineTotal)}</td>
    </tr>`;
  }).join('');
  return `
    <table class="lines">
      <thead><tr>
        <th>SKU<span class="zh">型号</span></th>
        <th>Description<span class="zh">品名</span></th>
        ${showSpec ? '<th>Specification<span class="zh">规格</span></th>' : ''}
        ${showTradeFields ? '<th>HS Code<span class="zh">海关编码</span></th><th>Origin<span class="zh">产地</span></th>' : ''}
        <th class="num">Qty<span class="zh">数量</span></th>
        <th class="num">Unit Price (${escapeHtml(currency)})<span class="zh">单价</span></th>
        <th class="num">Amount (${escapeHtml(currency)})<span class="zh">金额</span></th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function renderPackingTable(lines, productMap, cbmResult) {
  const cbmByProduct = new Map();
  if (cbmResult?.ok) {
    for (const line of cbmResult.lines) {
      if (line.ok) cbmByProduct.set(line.productId, line);
    }
  }
  const rows = lines.map((line) => {
    const product = productForLine(line, productMap);
    const cbmLine = cbmByProduct.get(line.productId);
    const dimensions = product?.packaging?.cartonDimensionsCm;
    const cartonSize = dimensions && [dimensions.length, dimensions.width, dimensions.height].every((value) => Number(value) > 0)
      ? `${Number(dimensions.length)} x ${Number(dimensions.width)} x ${Number(dimensions.height)}`
      : '-';
    const qty = Number(line.qty) || 0;
    return `<tr>
      <td>${escapeHtml(product?.sku || line.productId)}</td>
      <td>${escapeHtml(product?.name || '-')}</td>
      <td class="num">${qty.toLocaleString('en-US')}</td>
      <td class="num">${cbmLine?.unitsPerCarton || '-'}</td>
      <td class="num">${cbmLine ? cbmLine.cartons : '-'}</td>
      <td class="num">${cartonSize}</td>
      <td class="num">${cbmLine ? cbmLine.lineCbm.toFixed(3) : '-'}</td>
    </tr>`;
  }).join('');
  const totalCartons = cbmResult?.ok
    ? cbmResult.lines.filter((line) => line.ok).reduce((sum, line) => sum + Number(line.cartons || 0), 0)
    : 0;
  const totalRow = cbmResult?.ok
    ? `<tr><td colspan="5" style="text-align:right;font-weight:700;">Total cartons / CBM</td><td class="num" style="font-weight:700;">${totalCartons}</td><td class="num" style="font-weight:700;">${cbmResult.totalCbm.toFixed(3)} m³</td></tr>`
    : '';
  const warning = cbmResult?.hasWarnings
    ? '<p class="warning">Some lines are missing carton packaging specs (units/carton or carton dimensions) — cartons/CBM could not be computed for them. Update the product\'s packaging info to include them.</p>'
    : '';
  const suggestion = cbmResult?.ok && cbmResult.suggestedContainers?.length
    ? `<p class="muted">Suggested container(s): ${cbmResult.suggestedContainers.join(' + ')}</p>`
    : '';
  return `
    <table class="lines">
      <thead><tr>
        <th>SKU<span class="zh">型号</span></th>
        <th>Description<span class="zh">品名</span></th>
        <th class="num">Qty<span class="zh">数量</span></th>
        <th class="num">Units / carton<span class="zh">每箱件数</span></th>
        <th class="num">Cartons<span class="zh">箱数</span></th>
        <th class="num">Carton size (L x W x H cm)<span class="zh">箱尺寸</span></th>
        <th class="num">CBM (m³)<span class="zh">体积</span></th>
      </tr></thead>
      <tbody>${rows}${totalRow}</tbody>
    </table>
    ${warning}${suggestion}
  `;
}

function renderShippingBlock(shipping) {
  const details = [
    ['Forwarder', shipping?.forwarder],
    ['Forwarder Contact', shipping?.forwarderContact],
    ['Booking No.', shipping?.bookingNo],
    ['Booking Date', shipping?.bookingDate],
    ['Customs No.', shipping?.customsNo],
    ['Customs Date', shipping?.customsDate],
    ['Container', shipping?.containerType],
    ['Container No.', shipping?.containerNo],
    ['Seal No.', shipping?.sealNo],
    ['Vessel / Voyage', shipping?.vesselVoyage],
    ['Port of Loading', shipping?.originPort],
    ['Port of Discharge', shipping?.destinationPort],
    ['Actual Shipment Date', shipping?.actualShipmentDate],
    ['Freight', shipping?.freightAmount ? `${shipping.freightCurrency || ''} ${fmt(shipping.freightAmount)}`.trim() : ''],
    ['Freight Reference', shipping?.freightRef],
    ['Shipping Marks', shipping?.shippingMarks],
    ['Forwarder Note', shipping?.forwarderNote]
  ].filter(([, value]) => value);
  if (!details.length) return '<div class="section-box"><div class="section-head">Shipping Details<span class="zh">物流信息</span></div><div class="section-body"><span class="muted">Not specified</span></div></div>';
  return `<div class="section-box"><div class="section-head">Shipping Details<span class="zh">物流信息</span></div><div class="section-body"><div class="terms-grid">${details.map(([label, value]) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`).join('')}</div></div></div>`;
}

const TERM_LABELS = {
  'Incoterm': ['Price Term', '价格条款'],
  'Payment Terms': ['Payment Term', '付款方式'],
  'Expected Delivery': ['Delivery Time', '交货期'],
  'Estimated Shipment': ['Estimated Shipment', '预计出运'],
  'Actual Shipment': ['Actual Shipment', '实际出运'],
  'Port of Loading': ['Port of Loading', '装运港'],
  'Port of Discharge': ['Port of Discharge', '目的港'],
  'Validity': ['Validity', '报价有效期'],
  'Exchange Rate Basis': ['Exchange Rate Basis', '汇率基准']
};

function renderTermsBlock(snapshot, buyer, shipping, isPackingList) {
  const order = snapshot.order || {};
  const details = [
    ['Incoterm', snapshot.incoterm || order.incoterm],
    ['Payment Terms', buyer?.paymentTerms],
    ['Expected Delivery', order.expectedDeliveryDate],
    ['Estimated Shipment', order.estimatedShipmentDate],
    ['Actual Shipment', order.actualShipmentDate],
    ...(!isPackingList ? [
      ['Port of Loading', shipping?.originPort],
      ['Port of Discharge', shipping?.destinationPort]
    ] : [])
  ].filter(([, value]) => value);
  // 报价有效期与汇率锁定：仅价格型单据展示（snapshotVersion 3 起）。
  if (!isPackingList && snapshot.quoteValidUntil) {
    const days = snapshot.quoteValidityDays || '';
    details.push(['Validity', `${days ? `${days} days · ` : ''}valid until ${snapshot.quoteValidUntil}`]);
  }
  if (!isPackingList && snapshot.exchangeRate && snapshot.currency && snapshot.currency !== 'CNY') {
    details.push(['Exchange Rate Basis', `1 ${snapshot.currency} = ${fmt(snapshot.exchangeRate)} CNY${snapshot.exchangeRateDate ? ` (as of ${snapshot.exchangeRateDate})` : ''}`]);
  }
  if (!details.length) return '';
  const rows = details.map(([key, value]) => {
    const [en, zh] = TERM_LABELS[key] || [key, ''];
    return `<tr><td class="term-label">${escapeHtml(en)}${zh ? `<span class="zh">${escapeHtml(zh)}</span>` : ''}</td><td>${escapeHtml(value)}</td></tr>`;
  }).join('');
  return `<div class="section-box"><div class="section-head">Terms &amp; Conditions<span class="zh">报价条款</span></div><div class="section-body"><table class="terms-table"><tbody>${rows}</tbody></table></div></div>`;
}

export function renderDocumentHtml({ order, doc, customer, productMap, company, cbmResult }) {
  const snapshot = doc.snapshot;
  const seller = snapshot.seller || company;
  const buyer = snapshot.buyer || customer;
  const title = DOC_TITLE[doc.type] || doc.type.toUpperCase();
  const subtitle = DOC_SUBTITLE[doc.type] || '';
  const isPackingList = doc.type === 'packing_list';
  const isInvoiceLike = doc.type === 'invoice' || doc.type === 'pi';

  const bodyTable = isPackingList
    ? renderPackingTable(snapshot.lines, productMap, snapshot.packing || cbmResult)
    : renderPricingTable(snapshot.lines, productMap, snapshot.currency);

  const quoteCurrency = snapshot.currency || 'USD';
  const quoteSubtotal = Number(snapshot.subtotal !== undefined ? snapshot.subtotal : snapshot.totalAmount || 0);
  const quoteFreight = Number(snapshot.freightAmount || 0);
  const quoteInsurance = Number(snapshot.insuranceAmount || 0);
  const quoteDestination = Number(snapshot.destinationCharges || 0);
  const quoteDuty = Number(snapshot.duty || 0);
  const quoteGrand = Number(snapshot.grandTotal !== undefined ? snapshot.grandTotal : snapshot.totalAmount || 0);
  const totalsRows = [
    `<tr><td>Incoterm<span class="zh">贸易条款</span></td><td>${escapeHtml(snapshot.incoterm || '-')}</td></tr>`,
    `<tr><td>Sub-total<span class="zh">小计</span> (${escapeHtml(quoteCurrency)})</td><td>${fmt(quoteSubtotal)}</td></tr>`
  ];
  if (quoteFreight > 0) totalsRows.push(`<tr><td>Freight<span class="zh">海运费</span> (${escapeHtml(quoteCurrency)})</td><td>${fmt(quoteFreight)}</td></tr>`);
  if (quoteInsurance > 0) totalsRows.push(`<tr><td>Insurance<span class="zh">保险费</span> (${escapeHtml(quoteCurrency)})</td><td>${fmt(quoteInsurance)}</td></tr>`);
  if (quoteDestination > 0) totalsRows.push(`<tr><td>Destination Charges<span class="zh">目的港费用</span> (${escapeHtml(quoteCurrency)})</td><td>${fmt(quoteDestination)}</td></tr>`);
  if (quoteDuty > 0) totalsRows.push(`<tr><td>Duty<span class="zh">关税</span> (${escapeHtml(quoteCurrency)})</td><td>${fmt(quoteDuty)}</td></tr>`);
  totalsRows.push(`<tr class="grand"><td>Total<span class="zh">合计</span> (${escapeHtml(quoteCurrency)})</td><td>${fmt(quoteGrand)}</td></tr>`);
  const words = amountInWords(quoteGrand, quoteCurrency);

  const totalsBlock = !isPackingList ? `
    <div class="totals">
      ${words ? `<div class="words-box"><span class="zh">Total Amount in Words · 金额大写</span>${escapeHtml(words)}<div class="note-red">Note: The above price is for reference only. It is subject to final confirmation.<br>注：以上价格仅供参考，最终以双方确认的价格为准。</div></div>` : ''}
      <table>${totalsRows.join('')}</table>
    </div>
  ` : '';

  const welcomeBlock = doc.type === 'quote' ? `
    <div class="welcome">
      We are pleased to quote you the following items for your kind consideration.
      <span class="zh">我方荣幸向贵方报价如下产品，敬请审阅。</span>
    </div>
  ` : '';

  const bankBlock = isInvoiceLike && seller.bankInfo.length ? `
    <div class="section-box">
      <div class="section-head">Payment Details<span class="zh">付款信息</span></div>
      <div class="section-body">${seller.bankInfo.map((line) => escapeHtml(line)).join('<br>')}</div>
    </div>
  ` : '';

  const termsBlock = renderTermsBlock(snapshot, buyer, snapshot.shipping, isPackingList);
  const shippingBlock = isPackingList ? renderShippingBlock(snapshot.shipping) : '';

  const remarksBlock = (!isPackingList && (doc.type === 'quote' || doc.type === 'pi')) ? `
    <div class="section-box">
      <div class="section-head">Remarks<span class="zh">备注</span></div>
      <div class="section-body">
        ${snapshot.notes ? `<p>${escapeHtml(snapshot.notes)}</p>` : ''}
        <ol class="remarks-list">
          <li>Other specifications, colors or packaging can be customized upon request.<span class="zh">可根据客户要求定制其他规格、颜色或包装。</span></li>
          <li>If you have any questions, please feel free to contact us.<span class="zh">如有任何疑问，欢迎随时联系我们。</span></li>
        </ol>
      </div>
    </div>
  ` : '';
  const voidBanner = doc.status === 'voided' ? `
    <div class="void-banner">VOID / 已作废
      <small>作废时间：${escapeHtml(String(doc.voidedAt || '').slice(0, 16).replace('T', ' ') || '-')}<br>作废原因：${escapeHtml(doc.voidReason || '-')}</small>
    </div>
  ` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)} ${escapeHtml(doc.docNo)}</title>
<style>${baseStyles()}</style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      <div>
        <p class="company-name">${escapeHtml(seller.name)}</p>
        <p class="muted">Order: ${escapeHtml(order.orderNo)}</p>
      </div>
      <div>
        <p class="doc-title">${escapeHtml(title)}</p>
        ${subtitle ? `<p class="doc-subtitle">${escapeHtml(subtitle)}</p>` : ''}
        <p class="doc-meta">
          No: ${escapeHtml(doc.docNo)}${doc.version > 1 ? ` (Rev.${doc.version})` : ''}<br>
          Date: ${escapeHtml(String(doc.issuedAt).slice(0, 10))}
        </p>
      </div>
    </div>
    ${voidBanner}
    ${renderPartyBlock(seller, buyer)}
    ${welcomeBlock}
    ${shippingBlock}
    ${bodyTable}
    ${totalsBlock}
    ${termsBlock}
    ${bankBlock}
    ${remarksBlock}
    <div class="footer">
      <div class="sign-box">Seller Signature</div>
      <div class="sign-box">Buyer Acknowledgement</div>
    </div>
  </div>
</body>
</html>`;
}
