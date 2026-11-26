-- 0024: 报价阶段费用从「海运费/保险费」2 项扩展为完整 8 项货代费用明细
-- 新增 quote_freight_items（JSON 数组，复用出运阶段 FREIGHT_ITEM_KEYS 结构：
--   trucking/customs_clearance/port_charges/ocean_freight/insurance/destination_charges/duty/other）。
-- 报价单对外只展示「透明项」（ocean_freight/insurance/destination_charges/duty），计入 total_amount；
-- 「内部项」（trucking/customs_clearance/port_charges/other）仅存明细用于内部核算，不计入 total_amount、不列给客户。
-- quote_freight_amount / quote_insurance_amount 保留（透明项快照，向后兼容旧数据与渲染逻辑）。

ALTER TABLE sales_orders ADD COLUMN quote_freight_items TEXT;
