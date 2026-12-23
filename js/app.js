// 澄时智能日程与任务管理助手主交互控制器与实时渲染引擎

import {
  AUTH_ACCOUNTS,
  WEEK_DAYS,
  LLM_PRESETS,
  SUBSCRIPTION_PLANS,
  SCENARIO_PRESETS,
  UNDERCONSTRAINED_DEMO_PROMPT,
  DELAY_REASON_TAGS
} from './config.js';
import {
  solveThreePlans,
  checkScheduleConflicts,
  findNextConflictFreeSlot,
  splitIntoMicroTasks,
  formatMinutes,
  formatSlotLabel
} from './rule-solver.js';
import {
  evaluateClarificationNeed,
  decomposeGoalToTasks,
  formatConstraintsBadges
} from './nlu-engine.js';
import { TokenLedger, estimateChineseTokens } from './token-ledger.js';
import { triggerIcsDownload } from './ics-export.js';
import { callExternalPlanner, saveLlmConfig, testLlmConnection } from './llm-client.js';
import { AppState } from './state.js';

const state = new AppState();

// ======================== DOM 工具与 Toast ========================
const $ = (id) => document.getElementById(id);

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let toastTimer = null;
function showToast(message, variant = 'default') {
  const box = $('toast-container');
  box.innerHTML = '';
  if (toastTimer) clearTimeout(toastTimer);
  const el = document.createElement('div');
  el.className = `toast ${variant === 'warn' ? 'warn' : variant === 'danger' ? 'danger' : ''}`;
  el.textContent = message;
  box.appendChild(el);
  toastTimer = setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.22s';
    setTimeout(() => {
      if (el.parentNode) el.remove();
    }, 240);
  }, 2800);
}

// ======================== 登录认证模块 ========================
function initAuth() {
  $('btn-quick-fill').addEventListener('click', () => {
    $('login-username').value = 'judge_nx2026';
    $('login-password').value = 'ChengShi@2026';
    $('login-error').classList.add('hidden');
    $('login-username').focus();
    showToast('已填入评审体验账号，请点击“登录进入工作台”完成校验');
  });

  $('login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const user = $('login-username').value.trim();
    const pass = $('login-password').value;
    const errEl = $('login-error');

    if (!user || !pass) {
      errEl.textContent = '请输入账号和密码后再登录。';
      errEl.classList.remove('hidden');
      return;
    }

    const account = AUTH_ACCOUNTS[user];
    if (!account || account.password !== pass) {
      errEl.textContent = '账号或密码校验失败：请核对评审账号（judge_nx2026）与体验密码（ChengShi@2026）。';
      errEl.classList.remove('hidden');
      return;
    }

    errEl.classList.add('hidden');
    state.currentUser = { username: user, ...account };
    state.activeTab = 'calendar';
    state.ledgerFilter = 'ALL';
    state.ledger = new TokenLedger(account.defaultPlan || 'pro', 'xingchen');
    $('carrier-select').value = 'xingchen';
    $('topbar-user-chip').textContent = `${account.displayName} (${user})`;
    $('login-screen').classList.add('hidden');
    $('workspace-shell').classList.remove('hidden');

    // 登录后自动初始化默认银川 OPC 场景并渲染全部视图
    state.loadScenarioBaseline('opc_yinchuan', true);
    document.querySelectorAll('.scenario-chip').forEach((c) => {
      c.classList.toggle('active', c.getAttribute('data-scenario') === 'opc_yinchuan');
    });
    document.querySelectorAll('.ledger-filter-btn').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-filter') === 'ALL');
    });
    renderAll();
    showToast(`欢迎进入澄时工作台，当前账号：${account.displayName}`);
  });

  $('btn-logout').addEventListener('click', () => {
    state.currentUser = null;
    $('workspace-shell').classList.add('hidden');
    $('login-screen').classList.remove('hidden');
    $('login-password').value = '';
    $('login-error').classList.add('hidden');
  });
}

// ======================== 核心目标输入与智能求解流水线 ========================
async function handleUserGoalInput(rawInput) {
  const text = (rawInput || '').trim();
  if (!text) return;

  const nowTime = new Date().toTimeString().slice(0, 5);
  state.messages.push({
    id: `msg_u_${Date.now()}`,
    role: 'user',
    content: text,
    timestamp: nowTime
  });
  $('goal-input').value = '';
  renderChat();

  // 判断是在进行补充信息确认，还是输入了全新目标
  let combinedText = text;
  let currentRound = 0;
  if (state.clarification.active) {
    combinedText = `${state.clarification.accumulatedPrompt}；补充要求：${text}`;
    currentRound = state.clarification.round;
  }

  const evalRes = evaluateClarificationNeed(combinedText, currentRound);
  const summary = state.ledger.getSummary();

  // 记录轻量模型意图识别（若处于满额保护模式，则由本地规则接管，免 Token）
  const inTokFast = estimateChineseTokens(combinedText) + 180;
  const outTokFast = 95;
  if (summary.isDegraded) {
    state.ledger.record({
      action: evalRes.needsClarification ? '补充关键信息检查（满额保护由本地规则接管）' : '中文日程意图解析（满额保护由本地规则接管）',
      tier: 'rule',
      latencyMs: 1.8,
      rulesHit: ['INFO_CHECK'],
      degraded: true
    });
  } else {
    state.ledger.record({
      action: evalRes.needsClarification ? `第 ${evalRes.round}/2 轮关键信息补充确认` : '中文日程目标识别与条件提取',
      tier: 'fast',
      inputTokens: inTokFast,
      outputTokens: outTokFast,
      latencyMs: 165 + Math.random() * 55
    });
  }

  // 若缺关键信息，弹出最多 2 轮补充确认卡片
  if (evalRes.needsClarification) {
    state.clarification = {
      active: true,
      round: evalRes.round,
      accumulatedPrompt: combinedText,
      missingField: evalRes.missingField
    };

    state.messages.push({
      id: `msg_clarify_${Date.now()}`,
      role: 'assistant',
      tier: summary.isDegraded ? 'rule' : 'fast',
      title: `需要补充关键信息（第 ${evalRes.round}/2 轮确认）`,
      content: evalRes.question,
      quickReplies: evalRes.quickReplies,
      badges: formatConstraintsBadges(evalRes.constraints),
      timestamp: new Date().toTimeString().slice(0, 5)
    });

    renderAll();
    return;
  }

  // 关键信息齐备：结束追问，进入步骤拆解与本地排期规则求解
  state.clarification = { active: false, round: 0, accumulatedPrompt: '', missingField: null };
  const constraints = evalRes.constraints;
  state.currentConstraints = constraints;

  // 若用户在任意场景中输入了“中卫/考试/直播”等特征，同步激活对应场景规则
  if (constraints.sceneMode && constraints.sceneMode !== 'general') {
    state.sceneContext.sceneMode = constraints.sceneMode;
  }
  state.sceneContext.protectDeepWork = constraints.protectDeepWork || true;
  state.sceneContext.deadlineDayIndex = constraints.deadlineDayIndex;

  // 拆解子任务：若未满额保护，优先尝试自定义远程大模型；否则走内置规划与本地规则
  let tasks = null;
  let plannerTier = 'plan';
  let plannerNote = '';

  if (summary.isDegraded) {
    // 100% 额度用完：满额保护模式，暂停深度规划模型，由本地规则给出基础排期
    plannerTier = 'rule';
    tasks = decomposeGoalToTasks(constraints, state.confirmedEvents);
    state.ledger.record({
      action: '满额保护模式：由本地规则完成基础步骤拆解与排期',
      tier: 'rule',
      latencyMs: 2.1,
      rulesHit: ['QUOTA_PROTECT', 'overlap', 'travel_buffer', 'focus_window', 'daily_limit', 'task_order', 'scene_rule'],
      degraded: true
    });
    plannerNote = '当前处于满额保护模式：已暂停远程深度规划大模型调用，由本地规则引擎完成基础拆解、冲突检查与三套方案排期（免 Token）。';
  } else {
    let usedExternal = false;
    if (state.customLlm && state.customLlm.enabled) {
      const ext = await callExternalPlanner(combinedText, constraints, state.customLlm);
      if (ext.ok) {
        tasks = ext.tasks;
        usedExternal = true;
        state.ledger.record({
          action: '复杂目标步骤拆解（自定义远程大模型）',
          tier: 'plan',
          inputTokens: ext.usage.prompt_tokens,
          outputTokens: ext.usage.completion_tokens,
          latencyMs: ext.latencyMs,
          customModel: ext.model
        });
        plannerNote = `已通过自定义的远程大模型（${ext.model}）完成任务拆解，并交由本地排期规则完成冲突检查与三套方案求解。`;
      } else if (!ext.skipped) {
        showToast(`远程模型回退提示：${ext.error}`, 'warn');
      }
    }

    if (!usedExternal) {
      tasks = decomposeGoalToTasks(constraints, state.confirmedEvents);
      const inTokPlan = estimateChineseTokens(combinedText) + 460 + state.confirmedEvents.length * 38;
      const outTokPlan = tasks.reduce((acc, t) => acc + estimateChineseTokens(t.title) + 28, 120);
      state.ledger.record({
        action: `复杂目标步骤拆解（共 ${tasks.length} 项子任务）`,
        tier: 'plan',
        inputTokens: inTokPlan,
        outputTokens: outTokPlan,
        latencyMs: 390 + Math.random() * 140
      });
      plannerNote = `已把目标拆成 ${tasks.length} 个执行步骤，并由本地排期规则完成冲突检查与三套方案求解。`;
    }
  }

  // 核心步骤：始终由本地排期规则求解器（免 Token）执行冲突检查与 3 套方案求解
  const solveRes = solveThreePlans(state.confirmedEvents, tasks, state.sceneContext);
  const rulesTriggered = [...new Set(solveRes.initialConflicts.map((c) => c.ruleName))];

  state.ledger.record({
    action: `本地排期规则检查（查出 ${solveRes.initialConflicts.length} 项冲突，生成 3 套方案）`,
    tier: 'rule',
    latencyMs: solveRes.solveDurationMs,
    rulesHit: rulesTriggered.length ? rulesTriggered : ['全部 6 条规则'],
    degraded: summary.isDegraded
  });

  state.initialConflicts = solveRes.initialConflicts;
  state.draftPlans = solveRes.plans;
  state.selectedPlanId = solveRes.plans[0].id;
  state.pendingDraftToken = `DRAFT-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  state.lastSolveMs = solveRes.solveDurationMs;

  // 对话框插入结构化拆解与检查摘要卡片
  const bestPlan = solveRes.plans[0];
  state.messages.push({
    id: `msg_plan_${Date.now()}`,
    role: 'assistant',
    tier: plannerTier,
    title: `已拆出 ${tasks.length} 个步骤，查出 ${solveRes.initialConflicts.length} 项排期冲突`,
    content: `${plannerNote} 右侧周历已用虚线预览“${bestPlan.name}”（求解耗时 ${solveRes.solveDurationMs} ms，点击确认前正式日程不会改动）。`,
    badges: [
      ...formatConstraintsBadges(constraints),
      {
        label: solveRes.initialConflicts.length > 0
          ? `查出冲突：${solveRes.initialConflicts.length} 项（${rulesTriggered.join('、')}）`
          : '规则检查：无冲突',
        type: solveRes.initialConflicts.length > 0 ? 'red' : 'mint'
      }
    ],
    stepTasks: solveRes.orderedTasks,
    timestamp: new Date().toTimeString().slice(0, 5)
  });

  // 自动切回周历排期对比页，便于直观看到冲突与虚线预览
  if (state.activeTab !== 'calendar') {
    state.activeTab = 'calendar';
  }
  renderAll();
}

// ======================== 渲染：左侧对话流 ========================
function renderChat() {
  const feed = $('chat-feed');
  feed.innerHTML = state.messages
    .map((m) => {
      if (m.role === 'user') {
        return `<div class="msg-card msg-user">${escapeHtml(m.content)}</div>`;
      }
      const tierCls = m.tier === 'plan' ? 'tier-plan' : (m.tier === 'fast' ? 'tier-fast' : 'tier-rule');
      const tierText = m.tier === 'plan' ? '深度规划 + 本地校验' : (m.tier === 'fast' ? '轻量模型' : '本地规则（免 Token）');

      const badgesHtml = m.badges && m.badges.length
        ? `<div class="badge-row">${m.badges.map((b) => `<span class="mini-badge ${b.type || 'slate'}">${escapeHtml(b.label)}</span>`).join('')}</div>`
        : '';

      const quickHtml = m.quickReplies && m.quickReplies.length
        ? `<div class="clarify-box">
            ${m.quickReplies.map((q) => `<button type="button" class="clarify-option-btn" data-quick-reply="${escapeHtml(q)}">↳ ${escapeHtml(q)}</button>`).join('')}
           </div>`
        : '';

      const stepHtml = m.stepTasks && m.stepTasks.length
        ? `<div class="step-mini-list">
            ${m.stepTasks.map((t, idx) => {
              const depLabel = t.dependsOn && t.dependsOn.length ? `前置 ${t.dependsOn.length} 步` : '第一步';
              return `<div class="step-row">
                <span class="step-row-title">${idx + 1}. ${escapeHtml(t.title)}</span>
                <span class="step-row-meta tabular">${t.durationMin} 分钟，${depLabel}</span>
              </div>`;
            }).join('')}
           </div>`
        : '';

      const formattedBody = escapeHtml(m.content).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

      return `
        <div class="msg-card msg-assistant">
          <div class="msg-meta">
            <span class="msg-title">${escapeHtml(m.title || '澄时助手')}</span>
            <span class="tier-pill ${tierCls}">${tierText}</span>
          </div>
          <div>${formattedBody}</div>
          ${badgesHtml}
          ${stepHtml}
          ${quickHtml}
        </div>
      `;
    })
    .join('');

  // 绑定快捷补充选项按钮
  feed.querySelectorAll('.clarify-option-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      handleUserGoalInput(btn.getAttribute('data-quick-reply'));
    });
  });

  feed.scrollTop = feed.scrollHeight;

  // 更新输入框提示
  $('composer-status-hint').textContent = state.clarification.active
    ? `正在进行第 ${state.clarification.round}/2 轮信息确认，可点击上方选项或直接补充`
    : 'Enter 发送，支持任意中文日程目标与个人要求';
}

// ======================== 渲染：冲突检查 + 3 套方案对比 ========================
function renderConflictAndPlans() {
  const conflictBody = $('conflict-body');
  const conflictMeta = $('conflict-meta');
  const plansPanel = $('plans-panel');

  if (!state.draftPlans.length) {
    // 尚无待确认方案时，对当前已有正式周历做一次静默检查显示
    const liveCheck = checkScheduleConflicts(state.confirmedEvents, state.sceneContext);
    conflictMeta.textContent = `当前正式日程检查：共 ${state.confirmedEvents.length} 项日程，${liveCheck.length} 项待关注提示`;
    if (liveCheck.length === 0) {
      conflictBody.innerHTML = `<div class="conflict-ok-banner">✓ 当前正式周历已通过全部 6 条核心排期规则检查，没有时间重叠、通勤留白充足，上午专注时段保护完好。</div>`;
    } else {
      conflictBody.innerHTML = `<div class="conflict-grid">${liveCheck.map(renderConflictItemHtml).join('')}</div>`;
    }
    plansPanel.classList.add('hidden');
    return;
  }

  const selectedPlan = state.getSelectedPlan();
  const initCount = state.initialConflicts.length;
  const remCount = selectedPlan.metrics.remainingConflicts.length;
  conflictMeta.textContent = `原始安排查出 ${initCount} 项冲突，当前“${selectedPlan.shortName}”已解决 ${Math.max(0, initCount - remCount)} 项（剩余 ${remCount} 项）`;

  if (initCount === 0) {
    conflictBody.innerHTML = `<div class="conflict-ok-banner">✓ 原始目标时间与已有日程兼容，6 条排期规则检查均未发现冲突，系统仍为您生成 3 套节奏方案供挑选。</div>`;
  } else {
    conflictBody.innerHTML = `<div class="conflict-grid">${state.initialConflicts.map(renderConflictItemHtml).join('')}</div>`;
  }

  // 渲染 3 套排期方案对比卡
  plansPanel.classList.remove('hidden');
  $('solve-time-pill').textContent = `本地求解耗时 ${state.lastSolveMs} ms（免 Token）`;

  $('plans-grid').innerHTML = state.draftPlans
    .map((p) => {
      const isSelected = p.id === selectedPlan.id;
      const m = p.metrics;
      return `
        <div class="plan-card ${isSelected ? 'selected' : ''}" data-plan-id="${p.id}" role="button" tabindex="0">
          <div class="plan-card-top">
            <span class="plan-name">${escapeHtml(p.name)}</span>
            <span class="plan-tag">${escapeHtml(p.tag)}</span>
          </div>
          <p class="plan-summary">${escapeHtml(p.summary)}</p>
          <div class="metric-bars">
            <div class="metric-row">
              <span class="metric-label">专注时段保护</span>
              <div class="metric-track"><div class="metric-fill deep" style="width:${m.deepWorkProtectionRate}%"></div></div>
              <span class="metric-val tabular">${m.deepWorkProtectionRate}%</span>
            </div>
            <div class="metric-row">
              <span class="metric-label">冲突解决比例</span>
              <div class="metric-track"><div class="metric-fill" style="width:${m.conflictResolutionRate}%"></div></div>
              <span class="metric-val tabular">${m.conflictResolutionRate}%</span>
            </div>
            <div class="metric-row">
              <span class="metric-label">每日工时均衡</span>
              <div class="metric-track"><div class="metric-fill balance" style="width:${m.loadBalanceScore}%"></div></div>
              <span class="metric-val tabular">${m.loadBalanceScore}%</span>
            </div>
          </div>
          <div class="plan-foot tabular">
            <span>预计完工：<strong>${escapeHtml(m.makespanLabel)}</strong></span>
            <span>剩余冲突：${m.remainingConflicts.length} 项</span>
          </div>
        </div>
      `;
    })
    .join('');

  $('plans-grid').querySelectorAll('.plan-card').forEach((card) => {
    const selectPlanCard = () => {
      const pid = card.getAttribute('data-plan-id');
      if (state.selectedPlanId !== pid) {
        state.selectedPlanId = pid;
        state.ledger.record({
          action: `切换预览排期方案：${state.getSelectedPlan().shortName}`,
          tier: 'rule',
          latencyMs: 0.4,
          rulesHit: ['PREVIEW_DIFF']
        });
        renderAll();
      }
    };
    card.addEventListener('click', selectPlanCard);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectPlanCard();
      }
    });
  });

  $('confirm-bar-text').innerHTML = `
    草稿预览：${escapeHtml(selectedPlan.name)}，尚未写入正式日程
    <span>包含 ${selectedPlan.tasks.length} 个新时间块，确认后将生成防重复确认编号并支持一键撤回</span>
  `;
}

function renderConflictItemHtml(c) {
  return `
    <div class="conflict-item ${c.severity === 'critical' ? 'critical' : ''}">
      <div class="conflict-head">
        <span class="rule-tag">${escapeHtml(c.ruleName)}</span>
        <span class="conflict-slot tabular">${escapeHtml(c.timeRangeLabel)}</span>
      </div>
      <div class="conflict-reason">${escapeHtml(c.reason)}</div>
    </div>
  `;
}

// ======================== 渲染：7 天周视图可视化日历 ========================
function layoutDayEvents(dayEvents) {
  // 简单稳定的区间水平分列算法，避免任意事件卡片重叠遮挡
  const sorted = [...dayEvents].sort((a, b) => a.startMin - b.startMin || (b.endMin - b.startMin) - (a.endMin - a.startMin));
  const columns = [];
  const placements = [];

  for (const ev of sorted) {
    let placedCol = -1;
    for (let c = 0; c < columns.length; c++) {
      if (columns[c] <= ev.startMin) {
        placedCol = c;
        columns[c] = ev.endMin;
        break;
      }
    }
    if (placedCol === -1) {
      placedCol = columns.length;
      columns.push(ev.endMin);
    }
    placements.push({ ev, col: placedCol });
  }

  // 计算每个事件实际并行簇最大列数
  return placements.map((p) => {
    let maxCol = p.col;
    for (const q of placements) {
      if (Math.max(p.ev.startMin, q.ev.startMin) < Math.min(p.ev.endMin, q.ev.endMin)) {
        if (q.col > maxCol) maxCol = q.col;
      }
    }
    return { ...p, totalCols: maxCol + 1 };
  });
}

function renderWeekCalendar() {
  const wrap = $('week-calendar');
  const selectedPlan = state.getSelectedPlan();
  const draftItems = selectedPlan ? selectedPlan.tasks : [];

  const START_HOUR = 8;
  const END_HOUR = 22;
  const PX_PER_HOUR = 40;
  const TOTAL_MIN_START = START_HOUR * 60;

  const combined = [...state.confirmedEvents, ...draftItems];

  // 头部 7 天标题 + 每日有效工时统计
  const headerHtml = `
    <div class="week-cal-header">
      <div class="cal-corner">时间</div>
      ${WEEK_DAYS.map((d) => {
        const dayMins = combined
          .filter((e) => e.dayIndex === d.index)
          .reduce((sum, e) => sum + Math.max(0, e.endMin - e.startMin), 0);
        const hrs = (dayMins / 60).toFixed(1);
        return `
          <div class="cal-day-head">
            <span class="cal-day-name">${d.label}</span>
            <span class="cal-day-date tabular">${d.dateStr}</span>
            <span class="cal-day-load tabular">${hrs}h</span>
          </div>
        `;
      }).join('')}
    </div>
  `;

  // 左侧时间刻度轴
  let ticksHtml = '';
  for (let h = START_HOUR; h <= END_HOUR; h += 2) {
    const topPx = (h - START_HOUR) * PX_PER_HOUR;
    const adjustedTop = topPx === 0 ? 8 : (h === END_HOUR ? topPx - 2 : topPx);
    ticksHtml += `<div class="time-tick tabular" style="top:${adjustedTop}px">${String(h).padStart(2, '0')}:00</div>`;
  }

  // 上午专注保护时段位置（默认 09:00-11:00）
  const [dwStart, dwEnd] = state.sceneContext.deepWorkWindow || [540, 660];
  const dwTop = ((dwStart - TOTAL_MIN_START) / 60) * PX_PER_HOUR;
  const dwHeight = ((dwEnd - dwStart) / 60) * PX_PER_HOUR;

  // 选择一个在专注时段未被事件遮挡的工作日展示轻量“专注保护”水印
  let deepLabelDay = 0;
  for (let wd = 0; wd <= 4; wd++) {
    const busyInDeep = combined.some(
      (e) => e.dayIndex === wd && Math.max(e.startMin, dwStart) < Math.min(e.endMin, dwEnd)
    );
    if (!busyInDeep) {
      deepLabelDay = wd;
      break;
    }
  }

  // 7 天事件列
  const dayColsHtml = WEEK_DAYS.map((d) => {
    let linesHtml = '';
    for (let h = START_HOUR + 1; h < END_HOUR; h++) {
      linesHtml += `<div class="hour-line" style="top:${(h - START_HOUR) * PX_PER_HOUR}px"></div>`;
    }

    const deepBandHtml = d.index <= 4
      ? `<div class="deep-work-band" style="top:${dwTop}px; height:${dwHeight}px;">
           ${d.index === deepLabelDay ? '<span class="deep-work-label">专注保护</span>' : ''}
         </div>`
      : '';

    const dayEvs = combined.filter((e) => e.dayIndex === d.index);
    const placed = layoutDayEvents(dayEvs);

    const cardsHtml = placed
      .map(({ ev, col, totalCols }) => {
        const clampedStart = Math.max(TOTAL_MIN_START, ev.startMin);
        const clampedEnd = Math.min(END_HOUR * 60, ev.endMin);
        const top = ((clampedStart - TOTAL_MIN_START) / 60) * PX_PER_HOUR + 1;
        const height = Math.max(24, ((clampedEnd - clampedStart) / 60) * PX_PER_HOUR - 2);
        const widthPct = 100 / totalCols;
        const leftPct = col * widthPct;

        let cls = 'ev-confirmed';
        if (ev.isDraft) cls = 'ev-draft';
        else if (ev.overdue) cls = 'ev-overdue';
        else if (ev.locationType === 'intercity') cls = 'ev-intercity';
        else if (ev.category === 'exam') cls = 'ev-exam';
        else if (ev.category === 'livestream') cls = 'ev-livestream';
        else if (ev.fixed) cls = 'ev-fixed';

        const draftBadge = ev.isDraft ? `<span class="ev-draft-badge">草稿</span>` : '';
        const timeText = `${formatMinutes(ev.startMin)}-${formatMinutes(ev.endMin)}${ev.location ? ' ' + ev.location : ''}`;
        const tooltip = `${ev.title} (${formatSlotLabel(ev.dayIndex, ev.startMin, ev.endMin)})${ev.ruleNote ? '，' + ev.ruleNote : ''}`;

        return `
          <div class="cal-event ${cls}"
               title="${escapeHtml(tooltip)}"
               style="top:${top}px; height:${height}px; left:calc(${leftPct}% + 2px); width:calc(${widthPct}% - 4px);">
            <div class="ev-title">${draftBadge}${escapeHtml(ev.title)}</div>
            ${height >= 34 ? `<div class="ev-time tabular">${escapeHtml(timeText)}</div>` : ''}
          </div>
        `;
      })
      .join('');

    return `<div class="day-col">${linesHtml}${deepBandHtml}${cardsHtml}</div>`;
  }).join('');

  wrap.innerHTML = `${headerHtml}<div class="week-cal-grid"><div class="time-axis">${ticksHtml}</div>${dayColsHtml}</div>`;

  // 顶部确认编号状态徽章
  const txnBadge = $('txn-status-badge');
  if (state.lastConfirmedTxn) {
    txnBadge.textContent = `最近确认写入：${state.lastConfirmedTxn.txnId}（+${state.lastConfirmedTxn.count} 项）`;
    txnBadge.classList.remove('hidden');
  } else {
    txnBadge.classList.add('hidden');
  }
}

// ======================== 渲染：执行跟进与日终 3 分钟复盘 ========================
function renderExecutionAndEod() {
  const overdueTasks = state.tasks.filter((t) => t.status === 'overdue');
  const escBox = $('escalation-container');

  if (overdueTasks.length > 0) {
    const focusTask = overdueTasks[0];
    escBox.innerHTML = `
      <div class="escalation-card">
        <div class="escalation-head">
          <span class="escalation-title">临期未完成提醒，三键快速处理</span>
          <span class="tier-pill tier-rule">本地规则跟进（免 Token）</span>
        </div>
        <p class="escalation-desc">
          检测到任务“<strong>${escapeHtml(focusTask.title)}</strong>”（原排期 ${formatSlotLabel(focusTask.dayIndex, focusTask.startMin, focusTask.endMin)}，耗时 ${focusTask.durationMin} 分钟）已临期未勾选完成。请选择处理方式，确认后会立刻更新周历：
        </p>
        <div class="escalation-actions">
          <button type="button" class="esc-btn" data-esc-action="reschedule" data-task-id="${focusTask.id}">
            <strong>智能改期</strong>
            <span>自动寻找最近无冲突空档</span>
          </button>
          <button type="button" class="esc-btn" data-esc-action="split" data-task-id="${focusTask.id}">
            <strong>拆成 30 分钟小任务</strong>
            <span>降低起步门槛，拆成起步块与续作块</span>
          </button>
          <button type="button" class="esc-btn" data-esc-action="keep" data-task-id="${focusTask.id}">
            <strong>保持原计划</strong>
            <span>确认继续推进，30 分钟后再提醒</span>
          </button>
        </div>
      </div>
    `;

    escBox.querySelectorAll('.esc-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        handleEscalationAction(btn.getAttribute('data-esc-action'), btn.getAttribute('data-task-id'));
      });
    });
  } else {
    escBox.innerHTML = `
      <div class="panel-card" style="margin-bottom:14px; background:#F4FCFB; border-color:rgba(12,152,145,0.3);">
        <div style="font-size:13px; font-weight:700; color:var(--brand-primary);">✓ 当前暂无逾期积压事项</div>
        <div style="font-size:12px; color:var(--text-sub); margin-top:3px;">你可以点击下方任意未完成任务右侧的“模拟逾期提醒”，现场体验智能改期与拆成 30 分钟小任务。</div>
      </div>
    `;
  }

  // 渲染任务列表
  const totalCount = state.tasks.length;
  const doneCount = state.tasks.filter((t) => t.status === 'completed').length;
  $('task-count-sub').textContent = `已完成 ${doneCount} / ${totalCount} 项，逾期 ${overdueTasks.length} 项`;

  $('task-list').innerHTML = state.tasks
    .map((t) => {
      const isDone = t.status === 'completed';
      const isOverdue = t.status === 'overdue';
      return `
        <div class="task-item ${isDone ? 'done' : ''} ${isOverdue ? 'overdue' : ''}">
          <div class="task-left">
            <input type="checkbox" class="task-check" data-toggle-task="${t.id}" ${isDone ? 'checked' : ''} />
            <div>
              <div class="task-name">${escapeHtml(t.title)}</div>
              <div class="task-meta tabular">
                ${formatSlotLabel(t.dayIndex, t.startMin, t.endMin)}，${t.durationMin} 分钟，${escapeHtml(t.location || '工作室')}，${escapeHtml(t.dueLabel || '待执行')}
              </div>
            </div>
          </div>
          <div style="display:flex; gap:6px; flex-shrink:0;">
            ${!isDone && !isOverdue ? `<button type="button" class="btn btn-outline btn-sm" data-trigger-overdue="${t.id}">模拟逾期提醒</button>` : ''}
            ${isOverdue ? `<span class="mini-badge red">已触发逾期提醒</span>` : ''}
            ${isDone ? `<span class="mini-badge mint">已完成</span>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  $('task-list').querySelectorAll('.task-check').forEach((chk) => {
    chk.addEventListener('change', () => {
      const tid = chk.getAttribute('data-toggle-task');
      const task = state.tasks.find((x) => x.id === tid);
      if (!task) return;
      task.status = chk.checked ? 'completed' : 'pending';
      task.dueLabel = chk.checked ? '已勾选完成' : '待执行';
      const ev = state.confirmedEvents.find((e) => e.id === tid);
      if (ev) ev.overdue = false;
      state.ledger.record({
        action: `${chk.checked ? '勾选完成' : '取消完成'}任务：${task.title.slice(0, 14)}`,
        tier: 'rule',
        latencyMs: 0.3,
        rulesHit: ['TASK_STATE']
      });
      renderAll();
    });
  });

  $('task-list').querySelectorAll('[data-trigger-overdue]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tid = btn.getAttribute('data-trigger-overdue');
      const task = state.tasks.find((x) => x.id === tid);
      if (!task) return;
      task.status = 'overdue';
      task.dueLabel = '已触发临期提醒';
      const ev = state.confirmedEvents.find((e) => e.id === tid);
      if (ev) ev.overdue = true;
      state.ledger.record({
        action: `到期未完成自动巡检触发三键提醒：${task.title.slice(0, 14)}`,
        tier: 'rule',
        latencyMs: 0.6,
        rulesHit: ['ESCALATE_ALERT']
      });
      renderAll();
      showToast(`已对“${task.title}”弹出三键处理卡片（本地规则，免 Token）`);
    });
  });

  // 渲染日终 3 分钟复盘简报
  const completionRate = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
  const protectedHours = (
    state.confirmedEvents
      .filter((e) => e.isDeepWork)
      .reduce((acc, e) => acc + (e.endMin - e.startMin), 0) / 60
  ).toFixed(1);

  $('eod-kpi-grid').innerHTML = `
    <div class="eod-kpi">
      <div class="eod-kpi-val tabular">${completionRate}%</div>
      <div class="eod-kpi-label">当日任务完成率 (${doneCount}/${totalCount})</div>
    </div>
    <div class="eod-kpi">
      <div class="eod-kpi-val tabular">${state.avoidedConflictsCount + state.initialConflicts.length} 项</div>
      <div class="eod-kpi-label">累计提前避开冲突</div>
    </div>
    <div class="eod-kpi">
      <div class="eod-kpi-val tabular">${protectedHours} h</div>
      <div class="eod-kpi-label">已保护专注时长</div>
    </div>
  `;

  $('delay-reason-tags').innerHTML = DELAY_REASON_TAGS.map((tag) => {
    const sel = state.selectedDelayReasons.has(tag);
    return `<button type="button" class="reason-tag ${sel ? 'selected' : ''}" data-reason="${escapeHtml(tag)}">${escapeHtml(tag)}</button>`;
  }).join('');

  $('delay-reason-tags').querySelectorAll('.reason-tag').forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = btn.getAttribute('data-reason');
      if (state.selectedDelayReasons.has(r)) state.selectedDelayReasons.delete(r);
      else state.selectedDelayReasons.add(r);
      renderExecutionAndEod();
    });
  });

  // 动态提取“明日三件核心事”
  const pendingSorted = state.tasks
    .filter((t) => t.status !== 'completed')
    .sort((a, b) => a.dayIndex - b.dayIndex || a.startMin - b.startMin)
    .slice(0, 3);

  const top3 = pendingSorted.length > 0
    ? pendingSorted
    : [
        { title: '守住上午 09:00-11:00 专注创作时段', dayIndex: 1, startMin: 540, endMin: 660 },
        { title: '核对本周客户交付节点与外出通勤时间', dayIndex: 1, startMin: 840, endMin: 900 },
        { title: '晚间 21:00 完成 3 分钟日终复盘', dayIndex: 1, startMin: 1260, endMin: 1290 }
      ];

  $('tomorrow-top3').innerHTML = top3
    .map(
      (t, i) => `
      <div class="tomorrow-item">
        <span class="tomorrow-num">${i + 1}</span>
        <div style="min-width:0;">
          <div style="font-size:13px; font-weight:600; color:var(--text-main);">${escapeHtml(t.title)}</div>
          <div style="font-size:11.5px; color:var(--text-muted);" class="tabular">${formatSlotLabel(t.dayIndex, t.startMin, t.endMin)}</div>
        </div>
      </div>
    `
    )
    .join('');

  const briefText = buildEodBriefText(completionRate, doneCount, totalCount, protectedHours, top3);
  $('eod-summary-preview').textContent = briefText;
}

function buildEodBriefText(completionRate, doneCount, totalCount, protectedHours, top3) {
  const reasons = [...state.selectedDelayReasons].join('、') || '暂无明显延误原因';
  const topLines = top3.map((t, i) => `  (${i + 1}) ${t.title}（${formatSlotLabel(t.dayIndex, t.startMin, t.endMin)}）`).join('\n');
  return [
    `澄时日终 3 分钟复盘简报`,
    `1. 今日完成情况：${completionRate}%（完成 ${doneCount}/${totalCount} 项），提前避开冲突 ${state.avoidedConflictsCount + state.initialConflicts.length} 项，保护专注时段 ${protectedHours} 小时。`,
    `2. 延误与打断原因：${reasons}。`,
    `3. 明日三件核心事：`,
    topLines,
    `4. 用量说明：本次日终复盘由本地规则模板生成（免 Token 消耗）。`
  ].join('\n');
}

function handleEscalationAction(action, taskId) {
  const idx = state.tasks.findIndex((t) => t.id === taskId);
  if (idx === -1) return;
  const task = state.tasks[idx];

  if (action === 'reschedule') {
    const newSlot = findNextConflictFreeSlot(task, state.confirmedEvents, state.sceneContext, Math.min(6, task.dayIndex + 1));
    task.dayIndex = newSlot.dayIndex;
    task.startMin = newSlot.startMin;
    task.endMin = newSlot.endMin;
    task.status = 'pending';
    task.dueLabel = `智能改期至 ${formatSlotLabel(newSlot.dayIndex, newSlot.startMin, newSlot.endMin)}`;

    // 同步更新周历上的对应事件块
    const ev = state.confirmedEvents.find((e) => e.id === task.id);
    if (ev) {
      ev.dayIndex = newSlot.dayIndex;
      ev.startMin = newSlot.startMin;
      ev.endMin = newSlot.endMin;
      ev.overdue = false;
      ev.ruleNote = '本地规则智能改期，已避开冲突';
    } else {
      state.confirmedEvents.push({ ...task, fixed: false, overdue: false, ruleNote: '本地规则智能改期' });
    }

    state.ledger.record({
      action: `未完成三键处理：智能改期至 ${formatSlotLabel(newSlot.dayIndex, newSlot.startMin, newSlot.endMin)}`,
      tier: 'rule',
      latencyMs: 0.9,
      rulesHit: ['overlap', 'travel_buffer', 'focus_window', 'ESCALATE_RESCHEDULE']
    });
    showToast(`已完成智能改期（免 Token）：移至 ${formatSlotLabel(newSlot.dayIndex, newSlot.startMin, newSlot.endMin)}`);
  } else if (action === 'split') {
    const [micro1, micro2] = splitIntoMicroTasks(task, state.confirmedEvents, state.sceneContext);
    state.tasks.splice(idx, 1, micro1, micro2);

    // 替换周历事件为两个新拆分块
    state.confirmedEvents = state.confirmedEvents.filter((e) => e.id !== task.id);
    state.confirmedEvents.push(
      { ...micro1, fixed: false, overdue: false },
      { ...micro2, fixed: false, overdue: false }
    );

    state.ledger.record({
      action: `未完成三键处理：拆成 30 分钟起步小任务（1 拆 2）`,
      tier: 'rule',
      latencyMs: 1.1,
      rulesHit: ['overlap', 'task_order', 'ESCALATE_SPLIT_30M']
    });
    showToast(`已拆分为 30 分钟起步小任务与后续块（免 Token），周历已同步更新`);
  } else if (action === 'keep') {
    task.status = 'pending';
    task.dueLabel = '保持原计划（已设 30 分钟后再次提醒）';
    const ev = state.confirmedEvents.find((e) => e.id === task.id);
    if (ev) ev.overdue = false;

    state.ledger.record({
      action: `未完成三键处理：确认保持原计划`,
      tier: 'rule',
      latencyMs: 0.4,
      rulesHit: ['ESCALATE_KEEP']
    });
    showToast(`已保留原计划，并开启 30 分钟后再次提醒（免 Token）`);
  }

  renderAll();
}

// ======================== 渲染：Token 用量与算力管理 ========================
function renderTokenDashboard() {
  const s = state.ledger.getSummary();

  // 1. 顶部 4 张 KPI 卡片
  $('token-kpi-row').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">本地规则处理占比（免 Token）</div>
      <div class="kpi-value tabular">${s.ruleShareRate}%</div>
      <div class="kpi-sub tabular">本地规则 ${s.ruleCalls} 次 / 轻量模型 ${s.fastCalls} 次 / 深度模型 ${s.planCalls} 次</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">本月累计已用 Token</div>
      <div class="kpi-value tabular">${(s.usedTokens / 10000).toFixed(1)} 万</div>
      <div class="kpi-sub tabular">套餐额度 ${(s.quotaTokens / 10000).toFixed(0)} 万，剩余 ${(s.remainingTokens / 10000).toFixed(1)} 万</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">月度估算推理成本（当前通道参考价）</div>
      <div class="kpi-value tabular">¥${s.monthlyEstCost.toFixed(2)}</div>
      <div class="kpi-sub tabular">本会话新增 ¥${s.sessionCost.toFixed(4)}（${s.sessionTokens.toLocaleString()} Token）</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">当前算力通道与运行状态</div>
      <div class="kpi-value" style="font-size:18px; margin:7px 0 5px;">${escapeHtml(s.carrier.name)}</div>
      <div class="kpi-sub">${s.isDegraded ? '已开启满额保护模式' : `预计还可支撑约 ${s.estDaysLeft} 天`}</div>
    </div>
  `;

  // 2. 套餐选择器
  $('plan-tier-selector').innerHTML = Object.values(SUBSCRIPTION_PLANS)
    .map((p) => {
      const active = p.id === s.plan.id;
      const priceText = p.priceCny > 0 ? `¥${p.priceCny} / 月` : '社区试点免费包';
      return `
        <button type="button" class="plan-tier-btn ${active ? 'active' : ''}" data-select-plan="${p.id}">
          <strong>${escapeHtml(p.name)}</strong>
          <div class="tier-price tabular">${priceText}</div>
          <div class="tier-quota tabular">${escapeHtml(p.quotaLabel)}</div>
        </button>
      `;
    })
    .join('');

  $('plan-tier-selector').querySelectorAll('[data-select-plan]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ledger.setPlan(btn.getAttribute('data-select-plan'));
      state.ledger.record({
        action: `切换订阅套餐：${state.ledger.getPlan().name}`,
        tier: 'rule',
        latencyMs: 0.3,
        rulesHit: ['QUOTA_PLAN']
      });
      renderAll();
    });
  });

  // 3. 额度进度条与状态提示
  const fillCls = s.alertLevel === 'normal' ? '' : s.alertLevel;
  $('quota-bar-section').innerHTML = `
    <div class="quota-bar-head tabular">
      <span>当前套餐：<strong>${escapeHtml(s.plan.name)}</strong>（${escapeHtml(s.plan.quotaLabel)}）</span>
      <span>已用 <strong>${s.usagePercent}%</strong></span>
    </div>
    <div class="quota-track">
      <div class="quota-fill ${fillCls}" style="width:${s.usagePercent}%"></div>
    </div>
    <div class="quota-markers tabular">
      <span>0%</span>
      <span>70% 黄线提醒</span>
      <span>90% 橙线预警</span>
      <span>100% 暂停大模型保规则</span>
    </div>
  `;

  const alertBox = $('alert-status-box');
  alertBox.className = `alert-status-box ${s.alertLevel === 'normal' ? '' : s.alertLevel}`;
  alertBox.textContent = s.alertText;

  // 4. 宁夏算力券（2026-11-30 新政 20% 抵扣）成本微计算器
  renderVoucherCalculator();

  // 5. 实时用量明细表
  const filtered = state.ledgerFilter === 'ALL'
    ? state.ledger.entries
    : state.ledger.entries.filter((e) => e.tier === state.ledgerFilter);

  $('ledger-count-badge').textContent = `${filtered.length} 条记录`;
  $('ledger-tbody').innerHTML = filtered
    .map((e) => {
      const tierCls = e.tier === 'plan' ? 'tier-plan' : (e.tier === 'fast' ? 'tier-fast' : 'tier-rule');
      const degTag = e.degraded ? ' <span class="mini-badge amber">规则兜底</span>' : '';
      return `
        <tr>
          <td class="tabular" style="color:var(--text-muted);">${escapeHtml(e.timestamp)}</td>
          <td>${escapeHtml(e.action)}${degTag}</td>
          <td><span class="tier-pill ${tierCls}">${escapeHtml(e.tierLabel)}</span></td>
          <td>${escapeHtml(e.carrierName)} / <span style="color:var(--text-muted); font-size:11.5px;">${escapeHtml(e.modelName)}</span></td>
          <td class="tabular">${e.inputTokens.toLocaleString()} / ${e.outputTokens.toLocaleString()}</td>
          <td class="tabular">${e.latencyMs.toFixed(1)} ms</td>
          <td class="tabular" style="font-weight:600; color:${e.costCny === 0 ? 'var(--success-green)' : 'var(--text-main)'};">¥${e.costCny.toFixed(5)}</td>
        </tr>
      `;
    })
    .join('');
}

function renderVoucherCalculator() {
  const v = state.voucherInputs;
  const res = state.ledger.calculateVoucherEconomics(v);

  $('lbl-v-users').textContent = `${v.activeUsers} 人`;
  $('lbl-v-tokens').textContent = `${v.monthlyTokensWanPerUser} 万`;
  $('lbl-v-price').textContent = `¥${v.unitPricePerMillion.toFixed(1)} / 百万`;
  $('lbl-v-fee').textContent = `¥${v.avgMonthlyFee} / 人`;

  const maxCost = Math.max(1, res.rawMonthlyComputeCost);
  const rawW = 100;
  const netW = Math.round((res.netMonthlyComputeCost / maxCost) * 100);

  $('voucher-chart-svg').innerHTML = `
    <svg width="100%" height="76" viewBox="0 0 440 76" role="img" aria-label="自购算力与叠加算力券月度成本对比">
      <text x="0" y="15" font-size="11.5" fill="#475569" font-weight="600">自购推理算力成本（月度）</text>
      <rect x="0" y="21" width="330" height="14" rx="5" fill="#E2E8F0"/>
      <rect x="0" y="21" width="${Math.round(3.3 * rawW)}" height="14" rx="5" fill="#64748B"/>
      <text x="340" y="32" font-size="12" fill="#1E293B" font-weight="700">¥${res.rawMonthlyComputeCost.toFixed(1)}</text>

      <text x="0" y="53" font-size="11.5" fill="#025B64" font-weight="700">叠加 20% 宁夏算力券后净成本</text>
      <rect x="0" y="59" width="330" height="14" rx="5" fill="#E2E8F0"/>
      <rect x="0" y="59" width="${Math.round(3.3 * netW)}" height="14" rx="5" fill="#0C9891"/>
      <text x="340" y="70" font-size="12" fill="#059669" font-weight="700">¥${res.netMonthlyComputeCost.toFixed(1)}</text>
    </svg>
  `;

  $('voucher-result-grid').innerHTML = `
    <div class="v-stat">
      <div class="v-stat-label">单人月均算力成本</div>
      <div class="v-stat-val tabular">¥${res.costPerUserRaw} → ¥${res.costPerUserNet}</div>
    </div>
    <div class="v-stat">
      <div class="v-stat-label">年化算力券预计节省</div>
      <div class="v-stat-val accent tabular">¥${res.annualSaved.toLocaleString()}</div>
    </div>
    <div class="v-stat">
      <div class="v-stat-label">订阅毛利率（含券）</div>
      <div class="v-stat-val tabular">${res.netMarginRate}%</div>
    </div>
  `;
}

// ======================== 全局顶栏状态与总渲染 ========================
function renderTopbarAndChrome() {
  const s = state.ledger.getSummary();

  // 模式徽章与满额保护横幅
  const pill = $('mode-pill');
  const pillText = $('mode-pill-text');
  const banner = $('degrade-banner');
  if (s.isDegraded) {
    pill.classList.add('degraded');
    pillText.textContent = '满额保护模式，保留本地规则守护';
    banner.classList.remove('hidden');
  } else {
    pill.classList.remove('degraded');
    pillText.textContent = `智能分流在线，本地规则占比 ${s.ruleShareRate}%`;
    banner.classList.add('hidden');
  }

  // 一键撤回按钮状态
  const undoBtn = $('btn-undo-commit');
  if (state.undoStack.length > 0) {
    const topSnap = state.undoStack[state.undoStack.length - 1];
    undoBtn.disabled = false;
    undoBtn.className = 'btn btn-undo-active btn-sm';
    undoBtn.textContent = `一键撤回 (${topSnap.txnId.slice(-6)})`;
  } else {
    undoBtn.disabled = true;
    undoBtn.className = 'btn btn-outline btn-sm';
    undoBtn.textContent = '一键撤回上次写入';
  }

  // 导航 Tab 激活态与徽章
  document.querySelectorAll('.nav-tab').forEach((tab) => {
    const key = tab.getAttribute('data-tab');
    tab.classList.toggle('active', key === state.activeTab);
  });
  $('view-calendar').classList.toggle('hidden', state.activeTab !== 'calendar');
  $('view-execution').classList.toggle('hidden', state.activeTab !== 'execution');
  $('view-tokens').classList.toggle('hidden', state.activeTab !== 'tokens');

  const calBadge = $('badge-tab-calendar');
  if (state.draftPlans.length > 0) {
    calBadge.textContent = '待确认';
    calBadge.className = 'tab-badge warn';
    calBadge.classList.remove('hidden');
  } else {
    calBadge.classList.add('hidden');
  }

  const overdueCount = state.tasks.filter((t) => t.status === 'overdue').length;
  const execBadge = $('badge-tab-execution');
  execBadge.textContent = String(overdueCount);
  execBadge.className = overdueCount > 0 ? 'tab-badge alert' : 'tab-badge';

  const tokBadge = $('badge-tab-tokens');
  tokBadge.textContent = `${Math.round(s.usagePercent)}%`;
  tokBadge.className = s.isDegraded ? 'tab-badge alert tabular' : (s.usagePercent >= 70 ? 'tab-badge warn tabular' : 'tab-badge tabular');
}

function renderAll() {
  renderTopbarAndChrome();
  renderChat();
  renderConflictAndPlans();
  renderWeekCalendar();
  renderExecutionAndEod();
  renderTokenDashboard();
}

// ======================== 全局事件绑定 ========================
function initWorkspaceEvents() {
  // 顶部导航 Tab 切换
  document.querySelectorAll('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.activeTab = tab.getAttribute('data-tab');
      renderAll();
    });
  });

  // 运营商算力通道切换
  $('carrier-select').addEventListener('change', (e) => {
    state.ledger.setCarrier(e.target.value);
    const c = state.ledger.getCarrier();
    state.ledger.record({
      action: `切换算力通道至 ${c.name}`,
      tier: 'rule',
      latencyMs: 0.4,
      rulesHit: ['CARRIER_SWITCH']
    });
    renderAll();
    showToast(`算力通道已切换为：${c.fullName}`);
  });

  // 4 个场景与补充信息快捷按钮
  document.querySelectorAll('.scenario-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.scenario-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');

      const sc = chip.getAttribute('data-scenario');
      if (sc === 'clarify_demo') {
        state.clarification = { active: false, round: 0, accumulatedPrompt: '', missingField: null };
        handleUserGoalInput(UNDERCONSTRAINED_DEMO_PROMPT);
        return;
      }

      const preset = SCENARIO_PRESETS[sc];
      if (!preset) return;
      state.loadScenarioBaseline(sc, true);
      state.ledger.record({
        action: `载入演示场景：${preset.chipTitle}`,
        tier: 'rule',
        latencyMs: 0.8,
        rulesHit: ['SCENE_LOAD']
      });
      handleUserGoalInput(preset.prompt);
    });
  });

  // 自由输入目标发送
  $('btn-send-goal').addEventListener('click', () => {
    handleUserGoalInput($('goal-input').value);
  });
  $('goal-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleUserGoalInput($('goal-input').value);
    }
  });

  // 先确认再写入正式日程
  $('btn-confirm-write').addEventListener('click', () => {
    const res = state.confirmSelectedPlan();
    if (!res.ok) {
      showToast(res.reason, 'warn');
      return;
    }
    state.ledger.record({
      action: `确认写入正式日程（+${res.count} 项，确认编号 ${res.txnId}）`,
      tier: 'rule',
      latencyMs: 1.4,
      rulesHit: ['HUMAN_CONFIRM', 'DEDUP_COMMIT'],
      txnId: res.txnId
    });
    state.messages.push({
      id: `msg_commit_${Date.now()}`,
      role: 'assistant',
      tier: 'rule',
      title: `正式写入成功`,
      content: `已按“${res.planName}”将 ${res.count} 个时间块写入本周正式日程，并同步生成执行清单。顶部“一键撤回上次写入”按钮已激活，随时可以无损还原。`,
      badges: [
        { label: `确认编号：${res.txnId}`, type: 'teal' },
        { label: '防重复写入已锁定', type: 'mint' }
      ],
      timestamp: new Date().toTimeString().slice(0, 5)
    });
    renderAll();
    showToast(`写入成功（${res.txnId}），已激活顶部“一键撤回上次写入”按钮`);
  });

  // 暂不写入（丢弃草稿）
  $('btn-discard-draft').addEventListener('click', () => {
    state.clearDraft();
    state.ledger.record({
      action: '取消待确认方案（未改动正式日程）',
      tier: 'rule',
      latencyMs: 0.3,
      rulesHit: ['DRAFT_DISCARD']
    });
    renderAll();
    showToast('已放弃本次草稿，您的正式日程未作任何修改');
  });

  // 一键撤回上次写入
  $('btn-undo-commit').addEventListener('click', () => {
    const res = state.undoLastCommit();
    if (!res.ok) {
      showToast(res.reason, 'warn');
      return;
    }
    state.ledger.record({
      action: `一键无损撤回写入 ${res.undoneTxnId}（还原 ${res.restoredCount} 项）`,
      tier: 'rule',
      latencyMs: 0.7,
      rulesHit: ['SNAPSHOT_UNDO']
    });
    state.messages.push({
      id: `msg_undo_${Date.now()}`,
      role: 'assistant',
      tier: 'rule',
      title: `已无损撤回本次写入（${res.undoneTxnId}）`,
      content: `周历与任务清单已完整还原至“${res.planName}”写入前的状态，共撤回 ${res.restoredCount} 个时间块。`,
      badges: [{ label: '快照无损还原（免 Token）', type: 'mint' }],
      timestamp: new Date().toTimeString().slice(0, 5)
    });
    renderAll();
    showToast(`已撤回写入 ${res.undoneTxnId}，正式日历已无损还原`);
  });

  // 导出标准 .ics 日历文件
  const doExportIcs = () => {
    const info = triggerIcsDownload(state.confirmedEvents, `chengshi-schedule-${state.currentScenarioId}.ics`);
    state.ledger.record({
      action: `导出 RFC 5545 标准 .ics 日历（${info.eventCount} 条日程）`,
      tier: 'rule',
      latencyMs: 1.5,
      rulesHit: ['ICS_EXPORT']
    });
    renderAll();
    showToast(`已导出标准日历文件 ${info.filename}（含 ${info.eventCount} 项正式日程）`);
  };
  $('btn-export-ics').addEventListener('click', doExportIcs);
  $('btn-modal-export-ics').addEventListener('click', () => {
    doExportIcs();
    $('modal-sync').classList.add('hidden');
  });

  // 一键复制日终复盘简报
  $('btn-copy-eod').addEventListener('click', async () => {
    const text = $('eod-summary-preview').textContent;
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制“日终 3 分钟复盘简报”到剪贴板');
    } catch {
      showToast('已生成日终复盘简报（当前浏览器环境请手动全选复制）');
    }
    state.ledger.record({
      action: '导出或复制日终 3 分钟复盘简报',
      tier: 'rule',
      latencyMs: 0.4,
      rulesHit: ['EOD_TEMPLATE']
    });
    renderAll();
  });

  // 额度提醒与满额保护现场演练按钮
  document.querySelectorAll('[data-sim-ratio]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ratio = Number(btn.getAttribute('data-sim-ratio'));
      state.ledger.simulateUsageRatio(ratio === 0 ? null : ratio);
      const label = ratio >= 1 ? '触发 100% 满额保护（暂停大模型，保留本地规则）' : (ratio > 0 ? `模拟用量至 ${Math.round(ratio * 100)}% 提醒线` : '恢复正常套餐额度');
      state.ledger.record({
        action: label,
        tier: 'rule',
        latencyMs: 0.5,
        rulesHit: [ratio >= 1 ? 'QUOTA_PROTECT' : 'QUOTA_CHECK'],
        degraded: ratio >= 1
      });
      renderAll();
      if (ratio >= 1) {
        showToast('已开启满额保护模式：只暂停深度模型，本地规则冲突检查、改期与复盘照常运行', 'warn');
      } else if (ratio === 0) {
        showToast('已恢复正常套餐额度，本地规则与大模型智能分流全部恢复');
      } else {
        showToast(`已触发 ${Math.round(ratio * 100)}% 套餐额度提醒`);
      }
    });
  });

  $('btn-banner-upgrade').addEventListener('click', () => {
    state.ledger.setPlan('pro');
    state.ledger.simulateUsageRatio(null);
    state.ledger.record({
      action: '恢复专业版 1,000 万 Token 额度，解除满额保护',
      tier: 'rule',
      latencyMs: 0.4,
      rulesHit: ['QUOTA_RESTORE']
    });
    renderAll();
    showToast('已切换专业版并恢复全部智能分流能力');
  });

  $('btn-banner-goto-token').addEventListener('click', () => {
    state.activeTab = 'tokens';
    renderAll();
  });

  // 宁夏算力券滑块实时响应
  const bindSlider = (id, key, isFloat = false) => {
    $(id).addEventListener('input', (e) => {
      state.voucherInputs[key] = isFloat ? parseFloat(e.target.value) : parseInt(e.target.value, 10);
      renderVoucherCalculator();
    });
  };
  bindSlider('rng-v-users', 'activeUsers');
  bindSlider('rng-v-tokens', 'monthlyTokensWanPerUser');
  bindSlider('rng-v-price', 'unitPricePerMillion', true);
  bindSlider('rng-v-fee', 'avgMonthlyFee');

  // 用量明细表过滤与导出
  document.querySelectorAll('.ledger-filter-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.ledger-filter-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.ledgerFilter = btn.getAttribute('data-filter');
      renderTokenDashboard();
    });
  });

  $('btn-export-ledger').addEventListener('click', () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      account: state.currentUser?.username || 'judge_nx2026',
      summary: state.ledger.getSummary(),
      entries: state.ledger.entries
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'chengshi-token-ledger.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出算力分流与 Token 用量对账 JSON');
  });

  // 弹窗：自定义大模型接口与系统日历同步说明
  $('btn-open-sync').addEventListener('click', () => $('modal-sync').classList.remove('hidden'));
  $('btn-open-llm').addEventListener('click', () => {
    const b = state.customLlm;
    $('llm-preset').value = b.preset || 'xingchen';
    $('llm-endpoint').value = b.endpoint || LLM_PRESETS[b.preset || 'xingchen'].endpoint;
    $('llm-model').value = b.model || LLM_PRESETS[b.preset || 'xingchen'].model;
    $('llm-apikey').value = b.apiKey || '';
    $('llm-enabled').checked = Boolean(b.enabled);
    $('llm-test-result').classList.add('hidden');
    $('modal-llm').classList.remove('hidden');
  });

  $('llm-preset').addEventListener('change', (e) => {
    const p = LLM_PRESETS[e.target.value];
    if (p) {
      $('llm-endpoint').value = p.endpoint;
      $('llm-model').value = p.model;
    }
  });

  $('btn-test-llm').addEventListener('click', async () => {
    const cfg = {
      endpoint: $('llm-endpoint').value,
      model: $('llm-model').value,
      apiKey: $('llm-apikey').value
    };
    const box = $('llm-test-result');
    box.className = 'alert-status-box';
    box.textContent = '正在测试接口连通性...';
    box.classList.remove('hidden');
    const r = await testLlmConnection(cfg);
    box.className = `alert-status-box ${r.ok ? '' : 'warning'}`;
    box.textContent = r.message;
  });

  $('btn-reset-llm').addEventListener('click', () => {
    const defPreset = LLM_PRESETS.xingchen;
    state.customLlm = {
      preset: 'xingchen',
      endpoint: defPreset.endpoint,
      model: defPreset.model,
      apiKey: '',
      enabled: false
    };
    saveLlmConfig(state.customLlm);
    $('llm-preset').value = 'xingchen';
    $('llm-endpoint').value = defPreset.endpoint;
    $('llm-model').value = defPreset.model;
    $('llm-apikey').value = '';
    $('llm-enabled').checked = false;
    $('llm-test-result').classList.add('hidden');
    showToast('已恢复默认设置，当前使用内置解析与本地排期规则引擎');
  });

  $('btn-save-llm').addEventListener('click', () => {
    state.customLlm = {
      preset: $('llm-preset').value,
      endpoint: $('llm-endpoint').value.trim(),
      model: $('llm-model').value.trim(),
      apiKey: $('llm-apikey').value.trim(),
      enabled: $('llm-enabled').checked
    };
    saveLlmConfig(state.customLlm);
    $('modal-llm').classList.add('hidden');
    showToast(state.customLlm.enabled ? `已启用自定义远程大模型接口（${state.customLlm.model}）` : '已保存配置，当前使用内置解析与本地规则引擎');
  });

  document.querySelectorAll('.modal-close').forEach((btn) => {
    btn.addEventListener('click', () => {
      $(btn.getAttribute('data-close')).classList.add('hidden');
    });
  });

  document.querySelectorAll('.modal-backdrop').forEach((bd) => {
    bd.addEventListener('click', (e) => {
      if (e.target === bd) bd.classList.add('hidden');
    });
  });
}

// 挂载调试只读钩子（供浏览器自动化验证无感核对核心指标，不暴露在 UI）
window.__CHENGSHI_API__ = {
  getStateSummary: () => ({
    loggedIn: Boolean(state.currentUser),
    activeTab: state.activeTab,
    confirmedEventCount: state.confirmedEvents.length,
    draftPlanCount: state.draftPlans.length,
    initialConflictCount: state.initialConflicts.length,
    undoStackSize: state.undoStack.length,
    lastTxnId: state.lastConfirmedTxn?.txnId || null,
    ledgerSummary: state.ledger.getSummary()
  })
};

// 初始化入口
initAuth();
initWorkspaceEvents();
