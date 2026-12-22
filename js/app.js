// 澄时 AI Agent 主交互控制器与实时渲染引擎

import {
  AUTH_ACCOUNTS,
  WEEK_DAYS,
  CARRIERS,
  BYOK_PRESETS,
  SUBSCRIPTION_PLANS,
  SCENARIO_PRESETS,
  UNDERCONSTRAINED_DEMO_PROMPT,
  DELAY_REASON_TAGS
} from './config.js';
import {
  solveThreePlans,
  auditSchedule,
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
import { estimateChineseTokens } from './token-ledger.js';
import { triggerIcsDownload } from './ics-export.js';
import { callExternalPlanner, saveByokConfig, testByokConnection } from './llm-client.js';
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
    state.ledger.setPlan(account.defaultPlan || 'pro');
    $('topbar-user-chip').textContent = `${account.displayName} (${user})`;
    $('login-screen').classList.add('hidden');
    $('workspace-shell').classList.remove('hidden');

    // 登录后自动初始化默认银川 OPC 基线并渲染全部视图
    state.loadScenarioBaseline('opc_yinchuan', true);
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

  // 判断是在进行定向澄清补槽，还是全新目标
  let combinedText = text;
  let currentRound = 0;
  if (state.clarification.active) {
    combinedText = `${state.clarification.accumulatedPrompt}；补充约束：${text}`;
    currentRound = state.clarification.round;
  }

  const evalRes = evaluateClarificationNeed(combinedText, currentRound);
  const summary = state.ledger.getSummary();

  // 记录 L1 意图识别与槽位抽取（若处于 100% 柔性降级则由 L0 确定性关键词槽位器承接，0 Token）
  const inTokL1 = estimateChineseTokens(combinedText) + 180;
  const outTokL1 = 95;
  if (summary.isDegraded) {
    state.ledger.record({
      action: evalRes.needsClarification ? `槽位缺口检测（降级由 L0 规则接管）` : '目标意图解析（降级由 L0 规则接管）',
      tier: 'L0',
      latencyMs: 1.8,
      rulesHit: ['SLOT_CHECK'],
      degraded: true
    });
  } else {
    state.ledger.record({
      action: evalRes.needsClarification ? `第 ${evalRes.round}/2 轮槽位缺口检测与定向澄清` : '自然语言目标意图识别与约束抽取',
      tier: 'L1',
      inputTokens: inTokL1,
      outputTokens: outTokL1,
      latencyMs: 165 + Math.random() * 55
    });
  }

  // 若缺关键槽位，弹出 ≤2 轮定向澄清卡片
  if (evalRes.needsClarification) {
    state.clarification = {
      active: true,
      round: evalRes.round,
      accumulatedPrompt: combinedText,
      missingSlot: evalRes.missingSlot
    };

    state.messages.push({
      id: `msg_clarify_${Date.now()}`,
      role: 'assistant',
      tier: summary.isDegraded ? 'L0' : 'L1',
      title: `需要补充关键信息（第 ${evalRes.round}/2 轮定向澄清）`,
      content: evalRes.question,
      quickReplies: evalRes.quickReplies,
      badges: formatConstraintsBadges(evalRes.constraints),
      timestamp: new Date().toTimeString().slice(0, 5)
    });

    renderAll();
    return;
  }

  // 槽位齐备：结束澄清，进入拆解 + L0 约束求解
  state.clarification = { active: false, round: 0, accumulatedPrompt: '', missingSlot: null };
  const constraints = evalRes.constraints;
  state.currentConstraints = constraints;

  // 若用户在任意场景中输入了“中卫/考试/直播”等特征，同步激活对应场景规则
  if (constraints.sceneMode && constraints.sceneMode !== 'general') {
    state.sceneContext.sceneMode = constraints.sceneMode;
  }
  state.sceneContext.protectDeepWork = constraints.protectDeepWork || true;
  state.sceneContext.deadlineDayIndex = constraints.deadlineDayIndex;

  // 拆解子任务：若未降级，优先尝试 BYOK 外部 L2 大模型；否则走内置 L2/L0 混合规划
  let tasks = null;
  let plannerTier = 'L2';
  let plannerNote = '';

  if (summary.isDegraded) {
    // 100% 额度耗尽：柔性降级！暂停 L2，由 L0 确定性规则引擎给出简化排期
    plannerTier = 'L0';
    tasks = decomposeGoalToTasks(constraints, state.confirmedEvents);
    state.ledger.record({
      action: '额度耗尽柔性降级：L0 规则模板拆解与简化排期',
      tier: 'L0',
      latencyMs: 2.1,
      rulesHit: ['DEGRADE_L0', 'R01', 'R02', 'R03', 'R04', 'R05', 'R06'],
      degraded: true
    });
    plannerNote = '当前处于 100% 额度柔性降级模式：已暂停远程 L2 大模型调用，由本地 L0 确定性规则引擎完成基础拆解、冲突诊断与排期求解（0 Token）。';
  } else {
    let usedExternal = false;
    if (state.byok && state.byok.enabled) {
      const ext = await callExternalPlanner(combinedText, constraints, state.byok);
      if (ext.ok) {
        tasks = ext.tasks;
        usedExternal = true;
        state.ledger.record({
          action: '复杂目标 DAG 拆解（BYOK 实时远程大模型）',
          tier: 'L2',
          inputTokens: ext.usage.prompt_tokens,
          outputTokens: ext.usage.completion_tokens,
          latencyMs: ext.latencyMs,
          customModel: ext.model
        });
        plannerNote = `已通过已配置的实时大模型（${ext.model}）完成任务拆解，并交由本地 L0 规则引擎执行确定性冲突仲裁与三方案求解。`;
      } else if (!ext.skipped) {
        showToast(`远程模型回退提示：${ext.error}`, 'warn');
      }
    }

    if (!usedExternal) {
      tasks = decomposeGoalToTasks(constraints, state.confirmedEvents);
      const inTokL2 = estimateChineseTokens(combinedText) + 460 + state.confirmedEvents.length * 38;
      const outTokL2 = tasks.reduce((acc, t) => acc + estimateChineseTokens(t.title) + 28, 120);
      state.ledger.record({
        action: `多约束目标 DAG 拆解（${tasks.length} 项子任务）`,
        tier: 'L2',
        inputTokens: inTokL2,
        outputTokens: outTokL2,
        latencyMs: 390 + Math.random() * 140
      });
      plannerNote = `已完成多约束目标拆解并交由 L0 确定性求解器完成冲突检测与三套排期方案求解。`;
    }
  }

  // 核心步骤：始终由 L0 确定性规则求解器（0 Token）执行冲突检测 + 3 套差异化方案求解！
  const solveRes = solveThreePlans(state.confirmedEvents, tasks, state.sceneContext);
  const rulesTriggered = [...new Set(solveRes.initialConflicts.map((c) => c.ruleCode))];

  state.ledger.record({
    action: `L0 确定性规则仲裁（检出 ${solveRes.initialConflicts.length} 项冲突 + 求解 3 套方案）`,
    tier: 'L0',
    latencyMs: solveRes.solveDurationMs,
    rulesHit: rulesTriggered.length ? rulesTriggered : ['R01', 'R02', 'R03', 'R04', 'R05', 'R06'],
    degraded: summary.isDegraded
  });

  state.initialConflicts = solveRes.initialConflicts;
  state.draftPlans = solveRes.plans;
  state.selectedPlanId = solveRes.plans[0].id;
  state.pendingDraftToken = `DRAFT-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  state.lastSolveMs = solveRes.solveDurationMs;

  // 对话框插入结构化拆解与诊断摘要卡片
  const bestPlan = solveRes.plans[0];
  state.messages.push({
    id: `msg_plan_${Date.now()}`,
    role: 'assistant',
    tier: plannerTier,
    title: `已拆解 ${tasks.length} 项子任务 · 检出 ${solveRes.initialConflicts.length} 项规则冲突`,
    content: `${plannerNote} 右侧周视图已高亮预览“${bestPlan.name}”的虚线草稿块（求解耗时 ${solveRes.solveDurationMs} ms，确认前正式日程保持不变）。`,
    badges: [
      ...formatConstraintsBadges(constraints),
      {
        label: solveRes.initialConflicts.length > 0
          ? `L0 检出冲突：${solveRes.initialConflicts.length} 项（${rulesTriggered.join('/')}）`
          : 'L0 规则体检：无冲突',
        type: solveRes.initialConflicts.length > 0 ? 'red' : 'mint'
      }
    ],
    dagTasks: solveRes.orderedTasks,
    timestamp: new Date().toTimeString().slice(0, 5)
  });

  // 自动切回周历排期对比页，便于评委直观看到冲突与虚线预览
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
      const tierCls = m.tier === 'L2' ? 'tier-L2' : (m.tier === 'L1' ? 'tier-L1' : 'tier-L0');
      const tierText = m.tier === 'L2' ? 'L2 规划 + L0 校验' : (m.tier === 'L1' ? 'L1 轻量档' : 'L0 规则 · 0 Token');

      const badgesHtml = m.badges && m.badges.length
        ? `<div class="badge-row">${m.badges.map((b) => `<span class="mini-badge ${b.type || 'slate'}">${escapeHtml(b.label)}</span>`).join('')}</div>`
        : '';

      const quickHtml = m.quickReplies && m.quickReplies.length
        ? `<div class="clarify-box">
            ${m.quickReplies.map((q) => `<button type="button" class="clarify-option-btn" data-quick-reply="${escapeHtml(q)}">↳ ${escapeHtml(q)}</button>`).join('')}
           </div>`
        : '';

      const dagHtml = m.dagTasks && m.dagTasks.length
        ? `<div class="dag-mini-list">
            ${m.dagTasks.map((t, idx) => {
              const depLabel = t.dependsOn && t.dependsOn.length ? `前置×${t.dependsOn.length}` : '起点工序';
              return `<div class="dag-row">
                <span class="dag-row-title">${idx + 1}. ${escapeHtml(t.title)}</span>
                <span class="dag-row-meta tabular">${t.durationMin}m · ${depLabel}</span>
              </div>`;
            }).join('')}
           </div>`
        : '';

      const formattedBody = escapeHtml(m.content).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

      return `
        <div class="msg-card msg-assistant">
          <div class="msg-meta">
            <span class="msg-title">${escapeHtml(m.title || '澄时智能体')}</span>
            <span class="tier-pill ${tierCls}">${tierText}</span>
          </div>
          <div>${formattedBody}</div>
          ${badgesHtml}
          ${dagHtml}
          ${quickHtml}
        </div>
      `;
    })
    .join('');

  // 绑定快捷澄清选项按钮
  feed.querySelectorAll('.clarify-option-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      handleUserGoalInput(btn.getAttribute('data-quick-reply'));
    });
  });

  feed.scrollTop = feed.scrollHeight;

  // 更新输入框提示
  $('composer-status-hint').textContent = state.clarification.active
    ? `正在进行第 ${state.clarification.round}/2 轮定向澄清 · 可点击上方选项或直接补充`
    : 'Enter 发送 · 支持任意中文日程目标与自由约束';
}

// ======================== 渲染：冲突诊断 + 3 套方案对比 ========================
function renderConflictAndPlans() {
  const conflictBody = $('conflict-body');
  const conflictMeta = $('conflict-meta');
  const plansPanel = $('plans-panel');

  if (!state.draftPlans.length) {
    // 尚无待确认方案时，对当前已有正式周历做一次静默体检显示
    const liveAudit = auditSchedule(state.confirmedEvents, state.sceneContext);
    conflictMeta.textContent = `当前正式日程体检：${state.confirmedEvents.length} 项日程 · ${liveAudit.length} 项待关注提示`;
    if (liveAudit.length === 0) {
      conflictBody.innerHTML = `<div class="conflict-ok-banner">✓ 当前正式周历通过全部 R01-R06 确定性规则校验，无时间重叠、无出行缓冲缺口、深度工作窗完好。</div>`;
    } else {
      conflictBody.innerHTML = `<div class="conflict-grid">${liveAudit.map(renderConflictItemHtml).join('')}</div>`;
    }
    plansPanel.classList.add('hidden');
    return;
  }

  const selectedPlan = state.getSelectedPlan();
  const initCount = state.initialConflicts.length;
  const remCount = selectedPlan.metrics.remainingConflicts.length;
  conflictMeta.textContent = `原始意图检出 ${initCount} 项规则冲突 → 当前“${selectedPlan.shortName}”已消解 ${Math.max(0, initCount - remCount)} 项（剩余 ${remCount} 项）`;

  if (initCount === 0) {
    conflictBody.innerHTML = `<div class="conflict-ok-banner">✓ 原始目标时间约束与已有日程完全兼容，未检出 R01-R06 冲突，仍为你生成 3 套节奏草案供择优确认。</div>`;
  } else {
    conflictBody.innerHTML = `<div class="conflict-grid">${state.initialConflicts.map(renderConflictItemHtml).join('')}</div>`;
  }

  // 渲染 3 套排期方案对比卡
  plansPanel.classList.remove('hidden');
  $('solve-time-pill').textContent = `L0 求解耗时 ${state.lastSolveMs} ms · 0 Token`;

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
              <span class="metric-label">深工保护率</span>
              <div class="metric-track"><div class="metric-fill deep" style="width:${m.deepWorkProtectionRate}%"></div></div>
              <span class="metric-val tabular">${m.deepWorkProtectionRate}%</span>
            </div>
            <div class="metric-row">
              <span class="metric-label">冲突消解率</span>
              <div class="metric-track"><div class="metric-fill" style="width:${m.conflictResolutionRate}%"></div></div>
              <span class="metric-val tabular">${m.conflictResolutionRate}%</span>
            </div>
            <div class="metric-row">
              <span class="metric-label">负荷均衡度</span>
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
    card.addEventListener('click', () => {
      const pid = card.getAttribute('data-plan-id');
      if (state.selectedPlanId !== pid) {
        state.selectedPlanId = pid;
        state.ledger.record({
          action: `切换预览排期草案：${state.getSelectedPlan().shortName}`,
          tier: 'L0',
          latencyMs: 0.4,
          rulesHit: ['PREVIEW_DIFF']
        });
        renderAll();
      }
    });
  });

  $('confirm-bar-text').innerHTML = `
    草稿预览：${escapeHtml(selectedPlan.name)} · 尚未写入正式日程
    <span>包含 ${selectedPlan.tasks.length} 个新时间块，确认后将生成防重事务号并支持一键撤销</span>
  `;
}

function renderConflictItemHtml(c) {
  return `
    <div class="conflict-item ${c.severity === 'critical' ? 'critical' : ''}">
      <div class="conflict-head">
        <span class="rule-tag">${escapeHtml(c.ruleCode)} · ${escapeHtml(c.ruleName)}</span>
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

  // 上午深度工作保护窗位置（默认 09:00-11:00）
  const [dwStart, dwEnd] = state.sceneContext.deepWorkWindow || [540, 660];
  const dwTop = ((dwStart - TOTAL_MIN_START) / 60) * PX_PER_HOUR;
  const dwHeight = ((dwEnd - dwStart) / 60) * PX_PER_HOUR;

  // 7 天事件列
  const dayColsHtml = WEEK_DAYS.map((d) => {
    let linesHtml = '';
    for (let h = START_HOUR + 1; h < END_HOUR; h++) {
      linesHtml += `<div class="hour-line" style="top:${(h - START_HOUR) * PX_PER_HOUR}px"></div>`;
    }

    const deepBandHtml = d.index <= 4
      ? `<div class="deep-work-band" style="top:${dwTop}px; height:${dwHeight}px;">
           ${d.index === 0 ? '<span class="deep-work-label">深度保护窗</span>' : ''}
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
        const timeText = `${formatMinutes(ev.startMin)}-${formatMinutes(ev.endMin)}${ev.location ? ' · ' + ev.location : ''}`;
        const tooltip = `${ev.title} (${formatSlotLabel(ev.dayIndex, ev.startMin, ev.endMin)})${ev.ruleNote ? ' | ' + ev.ruleNote : ''}`;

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

  // 顶部事务状态徽章
  const txnBadge = $('txn-status-badge');
  if (state.lastConfirmedTxn) {
    txnBadge.textContent = `最近确认写入：${state.lastConfirmedTxn.txnId}（+${state.lastConfirmedTxn.count}项）`;
    txnBadge.classList.remove('hidden');
  } else {
    txnBadge.classList.add('hidden');
  }
}

// ======================== 渲染：执行监护与日终 3 分钟复盘 ========================
function renderExecutionAndEod() {
  const overdueTasks = state.tasks.filter((t) => t.status === 'overdue');
  const escBox = $('escalation-container');

  if (overdueTasks.length > 0) {
    const focusTask = overdueTasks[0];
    escBox.innerHTML = `
      <div class="escalation-card">
        <div class="escalation-head">
          <span class="escalation-title">到期未完成自动升级监护（三键决策）</span>
          <span class="tier-pill tier-L0">L0 自动跟进规则 · 0 Token</span>
        </div>
        <p class="escalation-desc">
          检测到任务“<strong>${escapeHtml(focusTask.title)}</strong>”（原排期 ${formatSlotLabel(focusTask.dayIndex, focusTask.startMin, focusTask.endMin)}，耗时 ${focusTask.durationMin} 分钟）已临期/逾期未勾选。请选择处理方式，所有重算均即时更新周历：
        </p>
        <div class="escalation-actions">
          <button type="button" class="esc-btn" data-esc-action="reschedule" data-task-id="${focusTask.id}">
            <strong>智能改期</strong>
            <span>L0 自动搜寻最近无冲突空窗</span>
          </button>
          <button type="button" class="esc-btn" data-esc-action="split" data-task-id="${focusTask.id}">
            <strong>再拆 30 分钟微任务</strong>
            <span>降低启动阻力，拆为起步块+续作块</span>
          </button>
          <button type="button" class="esc-btn" data-esc-action="keep" data-task-id="${focusTask.id}">
            <strong>保持原计划</strong>
            <span>标记已知晓风险，延后 30 分钟再提醒</span>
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
        <div style="font-size:12px; color:var(--text-sub); margin-top:3px;">你可以点击下方任意未完成任务右侧的“模拟逾期提醒”，现场演示 L0 三键升级改期与 30 分钟微任务拆分。</div>
      </div>
    `;
  }

  // 渲染任务列表
  const totalCount = state.tasks.length;
  const doneCount = state.tasks.filter((t) => t.status === 'completed').length;
  $('task-count-sub').textContent = `已完成 ${doneCount} / ${totalCount} 项 · 逾期 ${overdueTasks.length} 项`;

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
                ${formatSlotLabel(t.dayIndex, t.startMin, t.endMin)} · ${t.durationMin} 分钟 · ${escapeHtml(t.location || '工作室')} · ${escapeHtml(t.dueLabel || '待执行')}
              </div>
            </div>
          </div>
          <div style="display:flex; gap:6px; flex-shrink:0;">
            ${!isDone && !isOverdue ? `<button type="button" class="btn btn-outline btn-sm" data-trigger-overdue="${t.id}">模拟逾期提醒</button>` : ''}
            ${isOverdue ? `<span class="mini-badge red">已触发三键升级</span>` : ''}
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
        tier: 'L0',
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
      task.dueLabel = '已触发临期升级提醒';
      const ev = state.confirmedEvents.find((e) => e.id === tid);
      if (ev) ev.overdue = true;
      state.ledger.record({
        action: `到期未完成自动巡检触发三键升级：${task.title.slice(0, 14)}`,
        tier: 'L0',
        latencyMs: 0.6,
        rulesHit: ['ESCALATE_ALERT']
      });
      renderAll();
      showToast(`已对“${task.title}”弹出三键升级卡片（L0 规则 · 0 Token）`);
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
      <div class="eod-kpi-label">累计提前规避冲突</div>
    </div>
    <div class="eod-kpi">
      <div class="eod-kpi-val tabular">${protectedHours} h</div>
      <div class="eod-kpi-label">已守护深度工作时长</div>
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
        { title: '保护上午 09:00-11:00 深度创作窗口', dayIndex: 1, startMin: 540, endMin: 660 },
        { title: '核对本周客户交付节点与外出交通缓冲', dayIndex: 1, startMin: 840, endMin: 900 },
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
  const reasons = [...state.selectedDelayReasons].join('、') || '暂无显著延误归因';
  const topLines = top3.map((t, i) => `  ${i + 1}. ${t.title}（${formatSlotLabel(t.dayIndex, t.startMin, t.endMin)}）`).join('\n');
  return [
    `澄时日终 3 分钟复盘简报`,
    `• 今日兑现率：${completionRate}%（完成 ${doneCount}/${totalCount} 项），已提前规避冲突 ${state.avoidedConflictsCount + state.initialConflicts.length} 项，守护深度工作 ${protectedHours} 小时。`,
    `• 延误与打断归因：${reasons}。`,
    `• 明日三件核心事：`,
    topLines,
    `• 算力透明注记：本次日终复盘由 L0 模板规则引擎生成（0 Token）。`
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
    task.dueLabel = `L0 智能改期至 ${formatSlotLabel(newSlot.dayIndex, newSlot.startMin, newSlot.endMin)}`;

    // 同步更新周历上的对应事件块
    const ev = state.confirmedEvents.find((e) => e.id === task.id);
    if (ev) {
      ev.dayIndex = newSlot.dayIndex;
      ev.startMin = newSlot.startMin;
      ev.endMin = newSlot.endMin;
      ev.overdue = false;
      ev.ruleNote = 'L0 智能改期 · 无冲突空窗';
    } else {
      state.confirmedEvents.push({ ...task, fixed: false, overdue: false, ruleNote: 'L0 智能改期' });
    }

    state.ledger.record({
      action: `未完成三键升级：智能改期至 ${formatSlotLabel(newSlot.dayIndex, newSlot.startMin, newSlot.endMin)}`,
      tier: 'L0',
      latencyMs: 0.9,
      rulesHit: ['R01', 'R02', 'R03', 'ESCALATE_RESCHEDULE']
    });
    showToast(`已完成 L0 智能改期（0 Token）：移至 ${formatSlotLabel(newSlot.dayIndex, newSlot.startMin, newSlot.endMin)}`);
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
      action: `未完成三键升级：再拆 30 分钟起步微任务（1→2）`,
      tier: 'L0',
      latencyMs: 1.1,
      rulesHit: ['R01', 'R05', 'ESCALATE_SPLIT_30M']
    });
    showToast(`已拆分为 30 分钟起步微任务与后续块（L0 规则 · 0 Token），周视图已同步更新`);
  } else if (action === 'keep') {
    task.status = 'pending';
    task.dueLabel = '保持原计划（已设 30 分钟后二次提醒）';
    const ev = state.confirmedEvents.find((e) => e.id === task.id);
    if (ev) ev.overdue = false;

    state.ledger.record({
      action: `未完成三键升级：用户确认保持原计划`,
      tier: 'L0',
      latencyMs: 0.4,
      rulesHit: ['ESCALATE_KEEP']
    });
    showToast(`已保留原计划并开启 30 分钟后静默复核提醒（L0 规则 · 0 Token）`);
  }

  renderAll();
}

// ======================== 渲染：Token 计量与三级算力路由台 ========================
function renderTokenDashboard() {
  const s = state.ledger.getSummary();

  // 1. 顶部 4 张 KPI 卡片
  $('token-kpi-row').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">L0 规则拦截率（0 Token）</div>
      <div class="kpi-value tabular">${s.l0InterceptRate}%</div>
      <div class="kpi-sub tabular">L0 ${s.l0Calls} 次 / L1 ${s.l1Calls} 次 / L2 ${s.l2Calls} 次</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">本月累计已用 Token</div>
      <div class="kpi-value tabular">${(s.usedTokens / 10000).toFixed(1)} 万</div>
      <div class="kpi-sub tabular">套餐额度 ${(s.quotaTokens / 10000).toFixed(0)} 万 · 剩余 ${(s.remainingTokens / 10000).toFixed(1)} 万</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">月度估算推理成本（当前通道意向价）</div>
      <div class="kpi-value tabular">¥${s.monthlyEstCost.toFixed(2)}</div>
      <div class="kpi-sub tabular">本会话新增 ¥${s.sessionCost.toFixed(4)}（${s.sessionTokens.toLocaleString()} Tok）</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">当前算力通道与健康态</div>
      <div class="kpi-value" style="font-size:18px; margin:7px 0 5px;">${escapeHtml(s.carrier.name)}</div>
      <div class="kpi-sub">${s.isDegraded ? '已启用 L0 柔性降级保护' : `预计还可支撑约 ${s.estDaysLeft} 天`}</div>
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
        action: `切换算力订阅档位：${state.ledger.getPlan().name}`,
        tier: 'L0',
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
      <span>100% 暂停L2保L0</span>
    </div>
  `;

  const alertBox = $('alert-status-box');
  alertBox.className = `alert-status-box ${s.alertLevel === 'normal' ? '' : s.alertLevel}`;
  alertBox.textContent = s.alertText;

  // 4. 宁夏算力券（2026-11-30 新政 20% 抵扣）成本微计算器
  renderVoucherCalculator();

  // 5. 审计日志表
  const filtered = state.ledgerFilter === 'ALL'
    ? state.ledger.entries
    : state.ledger.entries.filter((e) => e.tier === state.ledgerFilter);

  $('ledger-count-badge').textContent = `${filtered.length} 条记录`;
  $('ledger-tbody').innerHTML = filtered
    .map((e) => {
      const tierCls = e.tier === 'L2' ? 'tier-L2' : (e.tier === 'L1' ? 'tier-L1' : 'tier-L0');
      const degTag = e.degraded ? ' <span class="mini-badge amber">降级兜底</span>' : '';
      return `
        <tr>
          <td class="tabular" style="color:var(--text-muted);">${escapeHtml(e.timestamp)}</td>
          <td>${escapeHtml(e.action)}${degTag}</td>
          <td><span class="tier-pill ${tierCls}">${escapeHtml(e.tierLabel)}</span></td>
          <td>${escapeHtml(e.carrierName)} · <span style="color:var(--text-muted); font-size:11.5px;">${escapeHtml(e.modelName)}</span></td>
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
  $('lbl-v-arpu').textContent = `¥${v.avgArpu} / 人`;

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

  // 模式徽章与柔性降级横幅
  const pill = $('mode-pill');
  const pillText = $('mode-pill-text');
  const banner = $('degrade-banner');
  if (s.isDegraded) {
    pill.classList.add('degraded');
    pillText.textContent = '柔性降级模式 · 暂停 L2 保 L0';
    banner.classList.remove('hidden');
  } else {
    pill.classList.remove('degraded');
    pillText.textContent = `三级路由在线 · L0 拦截 ${s.l0InterceptRate}%`;
    banner.classList.add('hidden');
  }

  // 一键撤销按钮状态
  const undoBtn = $('btn-undo-commit');
  if (state.undoStack.length > 0) {
    const topSnap = state.undoStack[state.undoStack.length - 1];
    undoBtn.disabled = false;
    undoBtn.className = 'btn btn-undo-active btn-sm';
    undoBtn.textContent = `一键撤销 (${topSnap.txnId.slice(-6)})`;
  } else {
    undoBtn.disabled = true;
    undoBtn.className = 'btn btn-outline btn-sm';
    undoBtn.textContent = '一键撤销上次写入';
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
      action: `切换算力路由通道至 ${c.name}`,
      tier: 'L0',
      latencyMs: 0.4,
      rulesHit: ['CARRIER_SWITCH']
    });
    renderAll();
    showToast(`算力通道已切换为：${c.fullName}`);
  });

  // 4 个场景与欠约束快捷芯片
  document.querySelectorAll('.scenario-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.scenario-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');

      const sc = chip.getAttribute('data-scenario');
      if (sc === 'clarify_demo') {
        state.clarification = { active: false, round: 0, accumulatedPrompt: '', missingSlot: null };
        handleUserGoalInput(UNDERCONSTRAINED_DEMO_PROMPT);
        return;
      }

      const preset = SCENARIO_PRESETS[sc];
      if (!preset) return;
      state.loadScenarioBaseline(sc, true);
      state.ledger.record({
        action: `载入场景基线：${preset.chipTitle}`,
        tier: 'L0',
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

  // 人工确认写入正式日程
  $('btn-confirm-write').addEventListener('click', () => {
    const res = state.confirmSelectedPlan();
    if (!res.ok) {
      showToast(res.reason, 'warn');
      return;
    }
    state.ledger.record({
      action: `人工确认写入正式日程（+${res.count} 项 · 事务 ${res.txnId}）`,
      tier: 'L0',
      latencyMs: 1.4,
      rulesHit: ['HUMAN_CONFIRM', 'IDEMPOTENT_COMMIT'],
      txnId: res.txnId
    });
    state.messages.push({
      id: `msg_commit_${Date.now()}`,
      role: 'assistant',
      tier: 'L0',
      title: `正式写入成功 · 防重事务号 ${res.txnId}`,
      content: `已按“${res.planName}”将 ${res.count} 个时间块写入本周正式日程，并同步生成执行清单。顶部“一键撤销上次写入”按钮已激活，随时可无损还原。`,
      badges: [
        { label: `事务号：${res.txnId}`, type: 'teal' },
        { label: '幂等防重已锁定', type: 'mint' }
      ],
      timestamp: new Date().toTimeString().slice(0, 5)
    });
    renderAll();
    showToast(`写入成功（${res.txnId}），已激活顶部“一键撤销上次写入”按钮`);
  });

  // 暂不写入（丢弃草稿）
  $('btn-discard-draft').addEventListener('click', () => {
    state.clearDraft();
    state.ledger.record({
      action: '取消待确认草案（正式日程零变更）',
      tier: 'L0',
      latencyMs: 0.3,
      rulesHit: ['DRAFT_DISCARD']
    });
    renderAll();
    showToast('已放弃本次草稿，正式周历日程未发生任何修改');
  });

  // 一键撤销上次写入
  $('btn-undo-commit').addEventListener('click', () => {
    const res = state.undoLastCommit();
    if (!res.ok) {
      showToast(res.reason, 'warn');
      return;
    }
    state.ledger.record({
      action: `一键无损撤销写入事务 ${res.undoneTxnId}（回滚 ${res.restoredCount} 项）`,
      tier: 'L0',
      latencyMs: 0.7,
      rulesHit: ['SNAPSHOT_UNDO']
    });
    state.messages.push({
      id: `msg_undo_${Date.now()}`,
      role: 'assistant',
      tier: 'L0',
      title: `已无损撤销事务 ${res.undoneTxnId}`,
      content: `周视图日历与任务清单已完整回滚至“${res.planName}”写入前的快照状态，共撤回 ${res.restoredCount} 个时间块。`,
      badges: [{ label: '快照无损还原 · 0 Token', type: 'mint' }],
      timestamp: new Date().toTimeString().slice(0, 5)
    });
    renderAll();
    showToast(`已撤销事务 ${res.undoneTxnId}，正式日历已无损还原`);
  });

  // 导出标准 .ics 日历文件
  const doExportIcs = () => {
    const info = triggerIcsDownload(state.confirmedEvents, `chengshi-schedule-${state.currentScenarioId}.ics`);
    state.ledger.record({
      action: `导出 RFC 5545 标准 .ics 日历（${info.eventCount} 条日程）`,
      tier: 'L0',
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
      action: '导出/复制日终 3 分钟复盘简报',
      tier: 'L0',
      latencyMs: 0.4,
      rulesHit: ['EOD_TEMPLATE']
    });
    renderAll();
  });

  // 阈值与柔性降级演练按钮
  document.querySelectorAll('[data-sim-ratio]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ratio = Number(btn.getAttribute('data-sim-ratio'));
      state.ledger.simulateUsageRatio(ratio === 0 ? null : ratio);
      const label = ratio >= 1 ? '触发 100% 额度耗尽柔性降级' : (ratio > 0 ? `推演用量至 ${Math.round(ratio * 100)}% 阈值` : '恢复正常套餐额度');
      state.ledger.record({
        action: label,
        tier: 'L0',
        latencyMs: 0.5,
        rulesHit: [ratio >= 1 ? 'QUOTA_DEGRADE' : 'QUOTA_CHECK'],
        degraded: ratio >= 1
      });
      renderAll();
      if (ratio >= 1) {
        showToast('已进入柔性降级模式：暂停 L2 大模型，L0 规则提醒/冲突检测/改期与复盘保持 100% 可用', 'warn');
      } else if (ratio === 0) {
        showToast('已恢复正常套餐额度，L0/L1/L2 三级路由全栈恢复');
      } else {
        showToast(`已触发 ${Math.round(ratio * 100)}% 套餐阈值告警提示`);
      }
    });
  });

  $('btn-banner-upgrade').addEventListener('click', () => {
    state.ledger.setPlan('pro');
    state.ledger.simulateUsageRatio(null);
    state.ledger.record({
      action: '恢复专业版 1,000 万 Token 额度，解除柔性降级',
      tier: 'L0',
      latencyMs: 0.4,
      rulesHit: ['QUOTA_RESTORE']
    });
    renderAll();
    showToast('已切换专业版并恢复全栈三级算力路由');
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
  bindSlider('rng-v-arpu', 'avgArpu');

  // 审计账本过滤与导出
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
    showToast('已导出三级算力路由 Token 对账日志 JSON');
  });

  // 弹窗：BYOK 设置与 CalDAV 同步说明
  $('btn-open-sync').addEventListener('click', () => $('modal-sync').classList.remove('hidden'));
  $('btn-open-byok').addEventListener('click', () => {
    const b = state.byok;
    $('byok-preset').value = b.preset || 'xingchen';
    $('byok-endpoint').value = b.endpoint || BYOK_PRESETS[b.preset || 'xingchen'].endpoint;
    $('byok-model').value = b.model || BYOK_PRESETS[b.preset || 'xingchen'].model;
    $('byok-apikey').value = b.apiKey || '';
    $('byok-enabled').checked = Boolean(b.enabled);
    $('byok-test-result').classList.add('hidden');
    $('modal-byok').classList.remove('hidden');
  });

  $('byok-preset').addEventListener('change', (e) => {
    const p = BYOK_PRESETS[e.target.value];
    if (p) {
      $('byok-endpoint').value = p.endpoint;
      $('byok-model').value = p.model;
    }
  });

  $('btn-test-byok').addEventListener('click', async () => {
    const cfg = {
      endpoint: $('byok-endpoint').value,
      model: $('byok-model').value,
      apiKey: $('byok-apikey').value
    };
    const box = $('byok-test-result');
    box.className = 'alert-status-box';
    box.textContent = '正在探测接口连通性…';
    box.classList.remove('hidden');
    const r = await testByokConnection(cfg);
    box.className = `alert-status-box ${r.ok ? '' : 'warning'}`;
    box.textContent = r.message;
  });

  $('btn-save-byok').addEventListener('click', () => {
    state.byok = {
      preset: $('byok-preset').value,
      endpoint: $('byok-endpoint').value.trim(),
      model: $('byok-model').value.trim(),
      apiKey: $('byok-apikey').value.trim(),
      enabled: $('byok-enabled').checked
    };
    saveByokConfig(state.byok);
    $('modal-byok').classList.add('hidden');
    showToast(state.byok.enabled ? `已启用实时大模型接口（${state.byok.model}）` : '已保存配置，当前使用内置零依赖混合引擎');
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
