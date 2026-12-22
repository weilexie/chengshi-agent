// 澄时集中式应用状态、防重复写入确认机制与一键撤回快照栈

import { SCENARIO_PRESETS } from './config.js';
import { TokenLedger } from './token-ledger.js';
import { loadLlmConfig } from './llm-client.js';

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function generateTxnId() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `TXN-${y}${m}${day}-${rand}`;
}

export class AppState {
  constructor() {
    this.currentUser = null;
    this.activeTab = 'calendar'; // 'calendar' | 'execution' | 'tokens'
    this.currentScenarioId = 'opc_yinchuan';
    this.sceneContext = {
      sceneMode: 'opc_intercity',
      deepWorkWindow: [540, 660],
      protectDeepWork: true,
      maxDailyLoadMin: 360
    };

    // 正式周历事件（未点击确认写入前绝不改动）
    this.confirmedEvents = [];
    // 执行跟进任务清单
    this.tasks = [];

    // 当前待确认的排期求解结果
    this.currentConstraints = null;
    this.initialConflicts = [];
    this.draftPlans = [];
    this.selectedPlanId = null;
    this.pendingDraftToken = null; // 防重复写入一次性确认凭证
    this.lastSolveMs = null;

    // 多轮信息确认状态（最多 2 轮）
    this.clarification = {
      active: false,
      round: 0,
      accumulatedPrompt: '',
      missingField: null
    };

    // 防重复写入记录与一键撤回快照栈
    this.processedTokens = new Set();
    this.undoStack = []; // [{ txnId, timestamp, planName, addedCount, prevEvents, prevTasks }]
    this.lastConfirmedTxn = null;

    // 复盘状态
    this.selectedDelayReasons = new Set(['客户微信临时改期']);
    this.avoidedConflictsCount = 0;

    // 对话记录
    this.messages = [];

    // Token 用量账本
    this.ledger = new TokenLedger('pro', 'xingchen');

    // 算力券测算器参数（默认对齐 70% 基础版 + 30% 专业版加权口径：108 万 Token × ¥3.5/百万 = ¥3.78/人月）
    this.voucherInputs = {
      activeUsers: 50,
      monthlyTokensWanPerUser: 108,
      unitPricePerMillion: 3.5,
      avgMonthlyFee: 44
    };

    // 可选自定义远程大模型接口配置
    this.customLlm = loadLlmConfig();

    // 用量明细过滤器
    this.ledgerFilter = 'ALL';

    this.loadScenarioBaseline('opc_yinchuan', false);
  }

  loadScenarioBaseline(scenarioId, resetMessages = true) {
    const preset = SCENARIO_PRESETS[scenarioId] || SCENARIO_PRESETS.opc_yinchuan;
    this.currentScenarioId = preset.id;
    this.sceneContext = {
      sceneMode: preset.sceneMode,
      deepWorkWindow: [...preset.deepWorkWindow],
      protectDeepWork: true,
      maxDailyLoadMin: preset.sceneMode === 'exam_week' ? 300 : 360
    };
    this.confirmedEvents = clone(preset.existingEvents);

    // 初始化执行清单：包含一条预置已完成任务与一条临期未完成演示任务
    const doneSeed = {
      id: `task_done_${preset.id}`,
      title: preset.id === 'student_nx'
        ? '小组分工表与路演大纲框架确认'
        : (preset.id === 'merchant_yc' ? '上场直播复盘与缺货清单核对' : '客户菜单风格参考图收集整理'),
      dayIndex: 0,
      startMin: 540,
      endMin: 600,
      durationMin: 60,
      location: '工作室',
      locationType: 'base',
      category: 'deep_work',
      isDeepWork: true,
      status: 'completed',
      dueLabel: '已完成',
      dependsOn: []
    };

    const overdueSeed = clone(preset.overdueSeedTask);
    this.tasks = [overdueSeed, doneSeed];

    // 将临期任务也同步体现在正式周历中（便于改期或拆分后在周历上直观看到变化）
    this.confirmedEvents.push({
      id: overdueSeed.id,
      title: overdueSeed.title,
      dayIndex: overdueSeed.dayIndex,
      startMin: overdueSeed.startMin,
      endMin: overdueSeed.endMin,
      location: overdueSeed.location,
      locationType: overdueSeed.locationType,
      category: overdueSeed.category,
      isDeepWork: overdueSeed.isDeepWork,
      fixed: false,
      overdue: true,
      ruleNote: '待跟进临期任务'
    });

    this.clearDraft();
    this.clarification = { active: false, round: 0, accumulatedPrompt: '', missingField: null };
    this.undoStack = [];
    this.lastConfirmedTxn = null;
    this.avoidedConflictsCount = 0;

    if (resetMessages) {
      this.messages = [
        {
          id: `msg_sys_${Date.now()}`,
          role: 'assistant',
          tier: 'rule',
          title: `已载入演示场景：${preset.chipTitle}`,
          content: `当前为“${preset.persona}”视角，已读取本周 ${preset.existingEvents.length} 项固定日程与上午 09:00-11:00 专注保护时段。你可以点击上方快捷场景试跑，或在下方自由输入任意中文日程目标。`,
          badges: [
            { label: `已有固定日程：${preset.existingEvents.length} 项`, type: 'slate' },
            { label: '上午专注保护：09:00-11:00', type: 'mint' }
          ],
          timestamp: new Date().toTimeString().slice(0, 5)
        }
      ];
    }
  }

  clearDraft() {
    this.currentConstraints = null;
    this.initialConflicts = [];
    this.draftPlans = [];
    this.selectedPlanId = null;
    this.pendingDraftToken = null;
    this.lastSolveMs = null;
  }

  getSelectedPlan() {
    if (!this.draftPlans.length) return null;
    return this.draftPlans.find((p) => p.id === this.selectedPlanId) || this.draftPlans[0];
  }

  /**
   * 防重复确认写入正式日程 + 记录可一键无损还原的快照
   */
  confirmSelectedPlan() {
    const plan = this.getSelectedPlan();
    if (!plan) return { ok: false, reason: '当前没有待确认的排期方案。' };
    if (!this.pendingDraftToken || this.processedTokens.has(this.pendingDraftToken)) {
      return { ok: false, reason: '该确认凭证已使用，防重复写入机制已拦截重复提交。' };
    }

    const txnId = generateTxnId();
    this.processedTokens.add(this.pendingDraftToken);

    // 保存写入前的完整快照用于一键撤回
    this.undoStack.push({
      txnId,
      timestamp: new Date().toTimeString().slice(0, 8),
      planName: plan.name,
      addedCount: plan.tasks.length,
      prevEvents: clone(this.confirmedEvents),
      prevTasks: clone(this.tasks),
      prevAvoidedConflicts: this.avoidedConflictsCount
    });

    // 写入正式周历与执行清单
    const addedEvents = plan.tasks.map((t) => ({
      id: `${t.id}_${txnId.slice(-4)}`,
      sourceTaskId: t.id,
      title: t.title,
      dayIndex: t.dayIndex,
      startMin: t.startMin,
      endMin: t.endMin,
      durationMin: t.durationMin,
      location: t.location,
      locationType: t.locationType,
      category: t.category,
      isDeepWork: t.isDeepWork,
      fixed: false,
      txnId,
      ruleNote: `${plan.shortName}，确认编号 ${txnId}`
    }));

    const addedTasks = addedEvents.map((ev, idx) => ({
      id: ev.id,
      title: ev.title,
      dayIndex: ev.dayIndex,
      startMin: ev.startMin,
      endMin: ev.endMin,
      durationMin: ev.durationMin,
      location: ev.location,
      locationType: ev.locationType,
      category: ev.category,
      isDeepWork: ev.isDeepWork,
      status: 'pending',
      dueLabel: `已写入正式日程（${plan.shortName}）`,
      txnId,
      dependsOn: plan.tasks[idx]?.dependsOn || []
    }));

    this.confirmedEvents.push(...addedEvents);
    this.tasks.unshift(...addedTasks);
    this.avoidedConflictsCount += Math.max(0, this.initialConflicts.length - plan.metrics.remainingConflicts.length);
    this.lastConfirmedTxn = {
      txnId,
      planName: plan.name,
      count: addedEvents.length,
      timestamp: new Date().toTimeString().slice(0, 8)
    };

    // 写入后清空草稿区（保留已写入结果在正式周历上）
    this.clearDraft();

    return { ok: true, txnId, count: addedEvents.length, planName: plan.name };
  }

  /**
   * 一键无损撤回最近一次正式写入
   */
  undoLastCommit() {
    if (this.undoStack.length === 0) {
      return { ok: false, reason: '当前没有可撤回的写入记录。' };
    }
    const snap = this.undoStack.pop();
    this.confirmedEvents = clone(snap.prevEvents);
    this.tasks = clone(snap.prevTasks);
    this.avoidedConflictsCount = snap.prevAvoidedConflicts;
    this.lastConfirmedTxn = this.undoStack.length > 0
      ? {
          txnId: this.undoStack[this.undoStack.length - 1].txnId,
          planName: this.undoStack[this.undoStack.length - 1].planName,
          count: this.undoStack[this.undoStack.length - 1].addedCount,
          timestamp: this.undoStack[this.undoStack.length - 1].timestamp
        }
      : null;

    return { ok: true, undoneTxnId: snap.txnId, restoredCount: snap.addedCount, planName: snap.planName };
  }
}
