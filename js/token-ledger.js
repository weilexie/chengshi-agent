// Token 用量账本、三档算力分流监控与 70%/90%/100% 满额保护引擎

import { CARRIERS, SUBSCRIPTION_PLANS, VOUCHER_POLICY } from './config.js';

export function estimateChineseTokens(text = '') {
  if (!text) return 0;
  // 中文约 1.45 token/字，英文与标点约 0.45 token/字符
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
    this.simulatedBaselineTokens = 186400; // 模拟本月前期累计已用（约 18.6 万 Token），便于展示真实月账单感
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
    // 预置数条今日前期典型记录（高比例由本地规则免 Token 处理）
    this.entries = [
      {
        id: 'LOG-001',
        timestamp: fmt(42),
        action: '读取本周已有日程并完成 6 条排期规则静默检查',
        tier: 'rule',
        tierLabel: '本地规则',
        carrierId: carrier.id,
        carrierName: carrier.name,
        modelName: '本地排期规则引擎',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: 1.2,
        costCny: 0,
        rulesHit: ['overlap', 'travel_buffer', 'focus_window', 'daily_limit'],
        degraded: false
      },
      {
        id: 'LOG-002',
        timestamp: fmt(31),
        action: '上午 09:00-11:00 专注保护时段检查',
        tier: 'rule',
        tierLabel: '本地规则',
        carrierId: carrier.id,
        carrierName: carrier.name,
        modelName: '本地排期规则引擎',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: 0.6,
        costCny: 0,
        rulesHit: ['focus_window'],
        degraded: false
      },
      {
        id: 'LOG-003',
        timestamp: fmt(19),
        action: '临期未完成事项自动巡检提醒',
        tier: 'rule',
        tierLabel: '本地规则',
        carrierId: carrier.id,
        carrierName: carrier.name,
        modelName: '本地排期规则引擎',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: 0.8,
        costCny: 0,
        rulesHit: ['daily_limit'],
        degraded: false
      },
      {
        id: 'LOG-004',
        timestamp: fmt(11),
        action: '中文日程意图识别与关键条件提取',
        tier: 'fast',
        tierLabel: '轻量模型',
        carrierId: carrier.id,
        carrierName: carrier.name,
        modelName: carrier.fastModel,
        inputTokens: 318,
        outputTokens: 142,
        totalTokens: 460,
        latencyMs: 194,
        costCny: Number(((460 / 1e6) * carrier.fastPricePerMillion).toFixed(5)),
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
      // 切换套餐时若处于模拟用完且新套餐额度更高，自动恢复正常状态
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
    const normalizedTier = tier === 'plan' ? 'plan' : (tier === 'fast' ? 'fast' : 'rule');
    const isRule = normalizedTier === 'rule';
    const inTok = isRule ? 0 : Math.max(0, Math.round(inputTokens));
    const outTok = isRule ? 0 : Math.max(0, Math.round(outputTokens));
    const total = inTok + outTok;

    const unitPrice = normalizedTier === 'plan'
      ? carrier.planPricePerMillion
      : (normalizedTier === 'fast' ? carrier.fastPricePerMillion : 0);
    const costCny = isRule ? 0 : Number(((total / 1e6) * unitPrice).toFixed(5));

    const modelName = customModel
      || (isRule ? '本地排期规则引擎' : (normalizedTier === 'fast' ? carrier.fastModel : carrier.planModel));

    const tierLabel = isRule ? '本地规则' : (normalizedTier === 'fast' ? '轻量模型' : '深度规划模型');

    const entry = {
      id: `LOG-${String(this.entries.length + 1).padStart(3, '0')}`,
      timestamp: new Date().toTimeString().slice(0, 8),
      action,
      tier: normalizedTier,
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
    const ruleCalls = this.entries.filter((e) => e.tier === 'rule').length;
    const fastCalls = this.entries.filter((e) => e.tier === 'fast').length;
    const planCalls = this.entries.filter((e) => e.tier === 'plan').length;
    const ruleShareRate = totalCalls > 0 ? Math.round((ruleCalls / totalCalls) * 100) : 80;

    let alertLevel = 'normal';
    let alertText = '额度充足，本地规则与大模型智能分流正常运行。';
    if (usagePercent >= 100) {
      alertLevel = 'degraded';
      alertText = '本月 Token 额度已用完：已开启满额保护模式，只暂停深度模型调用，不会产生意外扣费；本地排期规则照常提供冲突检查、改期、提醒与日终复盘。';
    } else if (usagePercent >= 90) {
      alertLevel = 'danger';
      alertText = '用量已达 90% 橙色预警：建议优先使用本地规则微调日程，接近上限时将自动切回规则保护模式，防止额外扣费。';
    } else if (usagePercent >= 70) {
      alertLevel = 'warning';
      alertText = '用量已达 70% 黄色提醒：建议先完成已确认排期任务，或按需升级至专业版 1,000 万 Token 套餐。';
    }

    const avgDailyTokens = 45000;
    const estDaysLeft = remainingTokens <= 0 ? 0 : Math.min(90, Math.max(1, Math.round(remainingTokens / avgDailyTokens)));

    const carrier = this.getCarrier();
    const monthlyEstCost = Number(((usedTokens / 1e6) * ((carrier.fastPricePerMillion * 0.45) + (carrier.planPricePerMillion * 0.55))).toFixed(2));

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
      ruleCalls,
      fastCalls,
      planCalls,
      ruleShareRate,
      sessionTokens,
      sessionCost: Number(sessionCost.toFixed(4)),
      monthlyEstCost
    };
  }

  /**
   * 宁夏算力券（2026-11-30 新政 20% 企业聚合抵扣）成本测算微计算器
   * 综合毛利率同步扣除单人 ¥2.2/月 通道与存储变动成本
   */
  calculateVoucherEconomics({ activeUsers = 50, monthlyTokensWanPerUser = 108, unitPricePerMillion = 3.5, avgMonthlyFee = 44 } = {}) {
    const safeUsers = Math.max(1, Number(activeUsers) || 50);
    const safeTokens = Math.max(1, Number(monthlyTokensWanPerUser) || 108);
    const safePrice = Math.max(0.1, Number(unitPricePerMillion) || 3.5);
    const safeFee = Math.max(1, Number(avgMonthlyFee) || 44);
    const totalMillionTokens = (safeUsers * safeTokens) / 100; // 万 -> 百万
    const rawMonthlyComputeCost = totalMillionTokens * safePrice;
    const voucherDiscount = rawMonthlyComputeCost * VOUCHER_POLICY.discountRate;
    const netMonthlyComputeCost = rawMonthlyComputeCost - voucherDiscount;

    const rawAnnualCost = rawMonthlyComputeCost * 12;
    const netAnnualCost = netMonthlyComputeCost * 12;
    const annualSaved = rawAnnualCost - netAnnualCost;

    const monthlyVarOpsCost = safeUsers * 2.2;
    const monthlyRevenue = safeUsers * safeFee;
    const rawMarginRate = monthlyRevenue > 0 ? ((monthlyRevenue - rawMonthlyComputeCost - monthlyVarOpsCost) / monthlyRevenue) * 100 : 0;
    const netMarginRate = monthlyRevenue > 0 ? ((monthlyRevenue - netMonthlyComputeCost - monthlyVarOpsCost) / monthlyRevenue) * 100 : 0;

    return {
      activeUsers: safeUsers,
      monthlyTokensWanPerUser: safeTokens,
      totalMillionTokens: Number(totalMillionTokens.toFixed(1)),
      rawMonthlyComputeCost: Number(rawMonthlyComputeCost.toFixed(2)),
      voucherDiscount: Number(voucherDiscount.toFixed(2)),
      netMonthlyComputeCost: Number(netMonthlyComputeCost.toFixed(2)),
      rawAnnualCost: Number(rawAnnualCost.toFixed(2)),
      netAnnualCost: Number(netAnnualCost.toFixed(2)),
      annualSaved: Number(annualSaved.toFixed(2)),
      costPerUserRaw: Number((rawMonthlyComputeCost / safeUsers).toFixed(2)),
      costPerUserNet: Number((netMonthlyComputeCost / safeUsers).toFixed(2)),
      rawMarginRate: Number(rawMarginRate.toFixed(1)),
      netMarginRate: Number(netMarginRate.toFixed(1))
    };
  }
}
