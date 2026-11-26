-- 0023: 报价阶段新增「海运费 / 保险费」字段
-- 由货代报价时提供，报价单按贸易条款决定是否计入合计并展示分项。
-- 存储值为已换算成订单币种（默认 USD）的金额，与出运阶段的 actual_freight、
-- shipping_json.freightItems（8 项货代明细）相互独立，不混用。

ALTER TABLE sales_orders ADD COLUMN quote_freight_amount REAL;
ALTER TABLE sales_orders ADD COLUMN quote_insurance_amount REAL;
