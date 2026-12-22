// Token 计量账本、三级算力路由监控与 70%/90%/100% 柔性降级引擎

import { CARRIERS, SUBSCRIPTION_PLANS, VOUCHER_POLICY } from './config.js';

export function estimateChineseTokens(text = '') {
  if (!text) return 0;
  // 中文约 1.35 token/字，英文与标点约 0.45 token/字符
  let cn = 0;
  let other = 0;
  for (const ch of String(text)) {
    if (/[\u4e00-\u9fff]/.test(ch)) cn++;
    else other++;
  }
  return Math.max(12, Math.round(cn * 1.45 + other * 0.45));
}

export class TokenLedger {
  constructor(initialPlanId = 'pro', initialCarrierId = 'xingchen') {
    this.planId = initialPlanId;
    this.carrierId = initialCarrierId;
    this.entries = [];
    this.simulatedBaselineTokens = 186400; // 模拟本月前期累计已用（约 18.6 万 Token），便于展示真实月账本感
    this.overrideUsageTokens = null; // 用于 70% / 90% / 100% 阈值演练
    this.seedInitialEntries();
  }

  seedInitialEntries() {
    const now = new Date();
    const fmt = (offsetMin) => {
      const d = new Date(now.getTime() - offsetMin * 60000);
      return d.toTimeString().slice(0, 8);
    };
    const carrier = CARRIERS[this.carrierId];
    // 预置数条今日前期真实典型流水（高比例 L0 规则拦截）
    this.entries = [
      {
        id: 'LOG-001',
        timestamp: fmt(42),
        action: '日历基线同步与 R01-R06 静默体检',
        tier: 'L0',
        tierLabel: 'L0 规则层',
        carrierId: carrier.id,
        carrierName: carrier.name,
        modelName: '本地确定性规则引擎',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: 1.2,
        costCny: 0,
        rulesHit: ['R01', 'R02', 'R03', 'R04'],
        degraded: false
      },
      {
        id: 'LOG-002',
        timestamp: fmt(31),
        action: '上午 09:00 深度工作保护窗锁定检查',
        tier: 'L0',
        tierLabel: 'L0 规则层',
        carrierId: carrier.id,
        carrierName: carrier.name,
        modelName: '本地确定性规则引擎',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: 0.6,
        costCny: 0,
        rulesHit: ['R03'],
        degraded: false
      },
      {
        id: 'LOG-003',
        timestamp: fmt(19),
        action: '临期未完成事项自动巡检提醒',
        tier: 'L0',
        tierLabel: 'L0 规则层',
        carrierId: carrier.id,
        carrierName: carrier.name,
        modelName: '本地确定性规则引擎',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: 0.8,
        costCny: 0,
        rulesHit: ['R04'],
        degraded: false
      },
      {
        id: 'LOG-004',
        timestamp: fmt(11),
        action: '单目标意图识别与槽位抽取',
        tier: 'L1',
        tierLabel: 'L1 轻量档',
        carrierId: carrier.id,
        carrierName: carrier.name,
        modelName: carrier.l1Model,
        inputTokens: 318,
        outputTokens: 142,
        totalTokens: 460,
        latencyMs: 194,
        costCny: Number(((460 / 1e6) * carrier.l1PricePerMillion).toFixed(5)),
        rulesHit: [],
        degraded: false
      }
    ];
  }

  getPlan() {
    return SUBSCRIPTION_PLANS[this.planId] || SUBSCRIPTION_PLANS.pro;
  }

  getCarrier() {
    return CARRIERS[this.carrierId] || CARRIERS.xingchen;
  }

  setPlan(planId) {
    if (SUBSCRIPTION_PLANS[planId]) {
      this.planId = planId;
      // 切换套餐时若处于模拟耗尽且新套餐额度更高，重新评估状态
      if (this.overrideUsageTokens !== null && this.overrideUsageTokens < this.getPlan().quotaTokens) {
        this.overrideUsageTokens = null;
      }
    }
  }

  setCarrier(carrierId) {
    if (CARRIERS[carrierId]) {
      this.carrierId = carrierId;
    }
  }

  record({ action, tier, inputTokens = 0, outputTokens = 0, latencyMs = 1.0, rulesHit = [], customModel = null, degraded = false, txnId = null }) {
    const carrier = this.getCarrier();
    const isL0 = tier === 'L0';
    const inTok = isL0 ? 0 : Math.max(0, Math.round(inputTokens));
    const outTok = isL0 ? 0 : Math.max(0, Math.round(outputTokens));
    const total = inTok + outTok;

    const unitPrice = tier === 'L2' ? carrier.l2PricePerMillion : (tier === 'L1' ? carrier.l1PricePerMillion : 0);
    const costCny = isL0 ? 0 : Number(((total / 1e6) * unitPrice).toFixed(5));

    const modelName = customModel
      || (tier === 'L0' ? '本地确定性规则引擎' : (tier === 'L1' ? carrier.l1Model : carrier.l2Model));

    const tierLabel = tier === 'L0' ? 'L0 规则层' : (tier === 'L1' ? 'L1 轻量档' : 'L2 规划档');

    const entry = {
      id: `LOG-${String(this.entries.length + 1).padStart(3, '0')}`,
      timestamp: new Date().toTimeString().slice(0, 8),
      action,
      tier,
      tierLabel,
      carrierId: carrier.id,
      carrierName: carrier.name,
      modelName,
      inputTokens: inTok,
      outputTokens: outTok,
      totalTokens: total,
      latencyMs: Number(latencyMs.toFixed(1)),
      costCny,
      rulesHit,
      txnId,
      degraded
    };

    this.entries.unshift(entry);
    return entry;
  }

  /**
   * 模拟达到指定百分比阈值（70 / 90 / 100）或恢复正常
   */
  simulateUsageRatio(ratio) {
    const quota = this.getPlan().quotaTokens;
    if (ratio === null || ratio <= 0) {
      this.overrideUsageTokens = null;
      return;
    }
    this.overrideUsageTokens = Math.round(quota * ratio);
  }

  getSummary() {
    const plan = this.getPlan();
    const sessionTokens = this.entries.reduce((acc, e) => acc + e.totalTokens, 0);
    const sessionCost = this.entries.reduce((acc, e) => acc + e.costCny, 0);
    const usedTokens = this.overrideUsageTokens !== null
      ? this.overrideUsageTokens
      : Math.min(plan.quotaTokens, this.simulatedBaselineTokens + sessionTokens);

    const remainingTokens = Math.max(0, plan.quotaTokens - usedTokens);
    const usagePercent = Math.min(100, Number(((usedTokens / plan.quotaTokens) * 100).toFixed(1)));

    const totalCalls = this.entries.length;
    const l0Calls = this.entries.filter((e) => e.tier === 'L0').length;
    const l1Calls = this.entries.filter((e) => e.tier === 'L1').length;
    const l2Calls = this.entries.filter((e) => e.tier === 'L2').length;
    const l0InterceptRate = totalCalls > 0 ? Math.round((l0Calls / totalCalls) * 100) : 80;

    let alertLevel = 'normal';
    let alertText = '额度健康 · L0/L1/L2 全栈路由正常运行';
    if (usagePercent >= 100) {
      alertLevel = 'degraded';
      alertText = '已触达 100% 月度额度上限：自动暂停 L2 大模型复杂规划，L0 确定性规则提醒、冲突检测、改期与复盘保持 100% 可用。';
    } else if (usagePercent >= 90) {
      alertLevel = 'danger';
      alertText = '用量已达 90% 橙色预警：建议优先采用 L0 规则微调，即将触发自动柔性降级以防止意外超额计费。';
    } else if (usagePercent >= 70) {
      alertLevel = 'warning';
      alertText = '用量已达 70% 黄色提醒：建议先完成已确认排期任务，或按需升级至专业版 1,000 万 Token 套餐。';
    }

    const avgDailyTokens = 45000;
    const estDaysLeft = remainingTokens <= 0 ? 0 : Math.min(90, Math.max(1, Math.round(remainingTokens / avgDailyTokens)));

    const carrier = this.getCarrier();
    const monthlyEstCost = Number(((usedTokens / 1e6) * ((carrier.l1PricePerMillion * 0.45) + (carrier.l2PricePerMillion * 0.55))).toFixed(2));

    return {
      plan,
      carrier,
      usedTokens,
      remainingTokens,
      quotaTokens: plan.quotaTokens,
      usagePercent,
      isDegraded: usagePercent >= 100,
      alertLevel,
      alertText,
      estDaysLeft,
      totalCalls,
      l0Calls,
      l1Calls,
      l2Calls,
      l0InterceptRate,
      sessionTokens,
      sessionCost: Number(sessionCost.toFixed(4)),
      monthlyEstCost
    };
  }

  /**
   * 宁夏算力券（2026-11-30 新政 20% 企业聚合抵扣）成本测算微计算器
   * 注：综合毛利率同步扣除单客 ¥2.2/月 通道/存储/短信变动成本，与财务模型严格一致
   */
  calculateVoucherEconomics({ activeUsers = 50, monthlyTokensWanPerUser = 108, unitPricePerMillion = 3.5, avgArpu = 44 }) {
    const totalMillionTokens = (activeUsers * monthlyTokensWanPerUser) / 100; // 万 -> 百万
    const rawMonthlyComputeCost = totalMillionTokens * unitPricePerMillion;
    const voucherDiscount = rawMonthlyComputeCost * VOUCHER_POLICY.discountRate;
    const netMonthlyComputeCost = rawMonthlyComputeCost - voucherDiscount;

    const rawAnnualCost = rawMonthlyComputeCost * 12;
    const netAnnualCost = netMonthlyComputeCost * 12;
    const annualSaved = rawAnnualCost - netAnnualCost;

    const monthlyVarOpsCost = activeUsers * 2.2;
    const monthlyRevenue = activeUsers * avgArpu;
    const rawMarginRate = monthlyRevenue > 0 ? ((monthlyRevenue - rawMonthlyComputeCost - monthlyVarOpsCost) / monthlyRevenue) * 100 : 0;
    const netMarginRate = monthlyRevenue > 0 ? ((monthlyRevenue - netMonthlyComputeCost - monthlyVarOpsCost) / monthlyRevenue) * 100 : 0;

    return {
      activeUsers,
      monthlyTokensWanPerUser,
      totalMillionTokens: Number(totalMillionTokens.toFixed(1)),
      rawMonthlyComputeCost: Number(rawMonthlyComputeCost.toFixed(2)),
      voucherDiscount: Number(voucherDiscount.toFixed(2)),
      netMonthlyComputeCost: Number(netMonthlyComputeCost.toFixed(2)),
      rawAnnualCost: Number(rawAnnualCost.toFixed(2)),
      netAnnualCost: Number(netAnnualCost.toFixed(2)),
      annualSaved: Number(annualSaved.toFixed(2)),
      costPerUserRaw: Number((rawMonthlyComputeCost / Math.max(1, activeUsers)).toFixed(2)),
      costPerUserNet: Number((netMonthlyComputeCost / Math.max(1, activeUsers)).toFixed(2)),
      rawMarginRate: Number(rawMarginRate.toFixed(1)),
      netMarginRate: Number(netMarginRate.toFixed(1))
    };
  }
}
