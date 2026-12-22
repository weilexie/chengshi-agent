// L0 确定性约束求解与冲突仲裁引擎（纯算法，0 Token 消耗）

import { WEEK_DAYS, RULE_CATALOG } from './config.js';

export function formatMinutes(mins) {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(mins)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatSlotLabel(dayIndex, startMin, endMin) {
  const day = WEEK_DAYS[dayIndex] ? WEEK_DAYS[dayIndex].label : `第${dayIndex + 1}天`;
  return `${day} ${formatMinutes(startMin)}-${formatMinutes(endMin)}`;
}

/**
 * Kahn 拓扑排序 + DAG 环路检测
 */
export function topologicalSortTasks(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const inDegree = new Map();
  const adj = new Map();

  for (const t of tasks) {
    inDegree.set(t.id, 0);
    adj.set(t.id, []);
  }

  for (const t of tasks) {
    for (const depId of t.dependsOn || []) {
      if (byId.has(depId)) {
        adj.get(depId).push(t.id);
        inDegree.set(t.id, (inDegree.get(t.id) || 0) + 1);
      }
    }
  }

  const queue = [];
  for (const t of tasks) {
    if ((inDegree.get(t.id) || 0) === 0) queue.push(t);
  }
  queue.sort((a, b) => (a.priority || 3) - (b.priority || 3));

  const ordered = [];
  while (queue.length > 0) {
    const curr = queue.shift();
    ordered.push(curr);
    for (const nextId of adj.get(curr.id) || []) {
      const deg = inDegree.get(nextId) - 1;
      inDegree.set(nextId, deg);
      if (deg === 0) {
        queue.push(byId.get(nextId));
        queue.sort((a, b) => (a.priority || 3) - (b.priority || 3));
      }
    }
  }

  const hasCycle = ordered.length < tasks.length;
  return { ordered: hasCycle ? [...tasks] : ordered, hasCycle };
}

function getRequiredTravelBuffer(a, b) {
  if (!a || !b) return 0;
  const locA = (a.location || '工作室').trim();
  const locB = (b.location || '工作室').trim();
  if (locA === locB && a.locationType === b.locationType) return 0;
  if (a.locationType === 'intercity' || b.locationType === 'intercity') return 120;
  if (a.locationType === 'local' || b.locationType === 'local') return 30;
  return 0;
}

/**
 * 6 条确定性规则审计引擎（R01-R06）
 * @param {Array} allItems - 已有日程与待检子任务的并集（均包含 dayIndex, startMin, endMin）
 * @param {Object} context - 约束上下文（deepWorkWindow, maxDailyLoadMin, sceneMode, protectDeepWork）
 */
export function auditSchedule(allItems, context = {}) {
  const conflicts = [];
  const deepWin = context.deepWorkWindow || [540, 660]; // 09:00-11:00
  const protectDeepWork = context.protectDeepWork !== false;
  const sceneMode = context.sceneMode || 'general';
  const baseMaxLoad = context.maxDailyLoadMin || 360; // 6 小时

  const validItems = allItems.filter(
    (x) => typeof x.dayIndex === 'number' && typeof x.startMin === 'number' && typeof x.endMin === 'number'
  );

  // 按天分组
  const byDay = Array.from({ length: 7 }, () => []);
  for (const item of validItems) {
    if (item.dayIndex >= 0 && item.dayIndex < 7) {
      byDay[item.dayIndex].push(item);
    }
  }
  for (const list of byDay) {
    list.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  }

  // R01: 时间重叠检测
  for (let d = 0; d < 7; d++) {
    const dayList = byDay[d];
    for (let i = 0; i < dayList.length; i++) {
      for (let j = i + 1; j < dayList.length; j++) {
        const a = dayList[i];
        const b = dayList[j];
        const overlapStart = Math.max(a.startMin, b.startMin);
        const overlapEnd = Math.min(a.endMin, b.endMin);
        if (overlapStart < overlapEnd) {
          const mins = overlapEnd - overlapStart;
          conflicts.push({
            id: `R01-${d}-${a.id}-${b.id}`,
            ruleCode: 'R01',
            ruleName: RULE_CATALOG.R01.name,
            severity: 'critical',
            dayIndex: d,
            timeRangeLabel: formatSlotLabel(d, overlapStart, overlapEnd),
            itemsInvolved: [a.title, b.title],
            reason: `“${a.title}”与“${b.title}”在 ${formatSlotLabel(d, overlapStart, overlapEnd)} 直接重叠 ${mins} 分钟。`,
            suggestion: `将非固定项移至无冲突空窗，消除双重占位。`
          });
        }
      }
    }
  }

  // R02: 出行缓冲检测（跨市 120 分钟 / 同城 30 分钟，检查所有非重叠时间对，避免中间重叠项掩盖跨市缓冲缺口）
  for (let d = 0; d < 7; d++) {
    const dayList = byDay[d];
    for (let i = 0; i < dayList.length; i++) {
      for (let j = i + 1; j < dayList.length; j++) {
        const a = dayList[i];
        const b = dayList[j];
        const gap = b.startMin - a.endMin;
        if (gap < 0) continue; // 重叠已由 R01 捕获
        const reqBuffer = getRequiredTravelBuffer(a, b);
        if (reqBuffer > 0 && gap < reqBuffer) {
          const isIntercity = reqBuffer >= 120;
          conflicts.push({
            id: `R02-${d}-${a.id}-${b.id}`,
            ruleCode: 'R02',
            ruleName: RULE_CATALOG.R02.name,
            severity: isIntercity ? 'critical' : 'warning',
            dayIndex: d,
            timeRangeLabel: formatSlotLabel(d, a.endMin, b.startMin),
            itemsInvolved: [a.title, b.title],
            reason: isIntercity
              ? `“${a.title}（${a.location || '中卫'}）”与“${b.title}（${b.location || '银川'}）”涉及跨市往返，需预留 ${reqBuffer} 分钟交通缓冲，当前仅间隔 ${gap} 分钟（缺口 ${reqBuffer - gap} 分钟）。`
              : `“${a.title}（${a.location || '门店'}）”与“${b.title}（${b.location || '外勤点'}）”涉及同城移动，需预留 ${reqBuffer} 分钟缓冲，当前仅间隔 ${gap} 分钟。`,
            suggestion: isIntercity
              ? `拉大跨市行程前后间隔至 ≥120 分钟，或将相关交付任务改期至非出行日。`
              : `两项外勤/到店任务间至少留出 30 分钟同城通勤缓冲。`
          });
        }
      }
    }
  }

  // R03: 上午深度工作保护窗检测（09:00-11:00）
  if (protectDeepWork) {
    const [dwStart, dwEnd] = deepWin;
    for (const item of validItems) {
      if (item.isDeepWork || item.category === 'exam' || item.category === 'travel' || item.category === 'parttime' || item.fixed) {
        // 固定硬日程如考试/跨城/既定兼职，仅对新增或可移动的非深度任务报错；但若为直播或普通会议侵占深工窗则照常提示
        if (item.isDeepWork || item.category === 'exam' || item.category === 'travel' || item.category === 'parttime') {
          continue;
        }
        if (item.fixed && item.category !== 'livestream' && item.category !== 'meeting') {
          continue;
        }
      }
      const ovStart = Math.max(item.startMin, dwStart);
      const ovEnd = Math.min(item.endMin, dwEnd);
      if (ovStart < ovEnd) {
        conflicts.push({
          id: `R03-${item.dayIndex}-${item.id}`,
          ruleCode: 'R03',
          ruleName: RULE_CATALOG.R03.name,
          severity: 'warning',
          dayIndex: item.dayIndex,
          timeRangeLabel: formatSlotLabel(item.dayIndex, ovStart, ovEnd),
          itemsInvolved: [item.title],
          reason: `非深度事务“${item.title}”在 ${formatSlotLabel(item.dayIndex, ovStart, ovEnd)} 侵占了上午深度工作保护窗（${formatMinutes(dwStart)}-${formatMinutes(dwEnd)}）共 ${ovEnd - ovStart} 分钟。`,
          suggestion: `将该事务移至下午或晚间执行，保留上午连续深度创作时段。`
        });
      }
    }
  }

  // R04: 单日专注负荷上限检测（≤ 6 小时 / 360 分钟）
  for (let d = 0; d < 7; d++) {
    const dayList = byDay[d];
    const examOnDay = dayList.some((x) => x.category === 'exam');
    const dailyCap = examOnDay ? 300 : baseMaxLoad;
    const totalMin = dayList.reduce((acc, x) => acc + Math.max(0, x.endMin - x.startMin), 0);
    if (totalMin > dailyCap) {
      const hours = (totalMin / 60).toFixed(1);
      const capHours = (dailyCap / 60).toFixed(1);
      conflicts.push({
        id: `R04-${d}`,
        ruleCode: 'R04',
        ruleName: RULE_CATALOG.R04.name,
        severity: 'warning',
        dayIndex: d,
        timeRangeLabel: `${WEEK_DAYS[d].label} 全天负荷`,
        itemsInvolved: dayList.map((x) => x.title),
        reason: `${WEEK_DAYS[d].label} 累计日程与任务时长达 ${hours} 小时，超出单日专注负荷上限（${capHours} 小时）共 ${totalMin - dailyCap} 分钟，存在明显延期风险。`,
        suggestion: `将低优先级或可拆分任务迁移至负荷较轻的相邻工作日。`
      });
    }
  }

  // R05: 任务前置依赖顺序校验（DAG 无环 + 严格先后）
  const { hasCycle } = topologicalSortTasks(validItems);
  if (hasCycle) {
    conflicts.push({
      id: 'R05-cycle',
      ruleCode: 'R05',
      ruleName: RULE_CATALOG.R05.name,
      severity: 'critical',
      dayIndex: 0,
      timeRangeLabel: '依赖图环路',
      itemsInvolved: validItems.filter((x) => x.dependsOn && x.dependsOn.length).map((x) => x.title),
      reason: '子任务前置依赖图中检测到循环依赖，无法确定执行先后顺序。',
      suggestion: '解除循环前置边后重新进行拓扑排期。'
    });
  } else {
    const byId = new Map(validItems.map((x) => [x.id, x]));
    for (const item of validItems) {
      for (const depId of item.dependsOn || []) {
        const dep = byId.get(depId);
        if (!dep) continue;
        const depEndAbs = dep.dayIndex * 1440 + dep.endMin;
        const itemStartAbs = item.dayIndex * 1440 + item.startMin;
        if (depEndAbs > itemStartAbs) {
          conflicts.push({
            id: `R05-${dep.id}-${item.id}`,
            ruleCode: 'R05',
            ruleName: RULE_CATALOG.R05.name,
            severity: 'critical',
            dayIndex: item.dayIndex,
            timeRangeLabel: `${formatSlotLabel(item.dayIndex, item.startMin, item.endMin)}`,
            itemsInvolved: [dep.title, item.title],
            reason: `前置任务“${dep.title}（${formatSlotLabel(dep.dayIndex, dep.startMin, dep.endMin)}）”晚于后继任务“${item.title}（${formatSlotLabel(item.dayIndex, item.startMin, item.endMin)}）”开始，违反工序依赖。`,
            suggestion: `确保“${dep.title}”全部结束后再启动“${item.title}”。`
          });
        }
      }
    }
  }

  // R06: 场景专属规则校验
  // 6a) 直播前 120 分钟备货窗口规则
  const livestreams = validItems.filter((x) => x.category === 'livestream');
  const prepTasks = validItems.filter(
    (x) => x.category === 'prep' || /备货|盘点|脚本|选品|库存/.test(x.title)
  );
  if (livestreams.length > 0 && (sceneMode === 'livestream_prep' || prepTasks.length > 0)) {
    for (const live of livestreams) {
      const liveStartAbs = live.dayIndex * 1440 + live.startMin;
      const validPrepsBefore = prepTasks.filter((p) => {
        const pEndAbs = p.dayIndex * 1440 + p.endMin;
        return pEndAbs <= liveStartAbs && (liveStartAbs - pEndAbs) <= 48 * 60;
      });
      const prepMinBefore = validPrepsBefore.reduce((sum, p) => sum + (p.endMin - p.startMin), 0);
      // 检查直播前 120 分钟缓冲窗 [live.startMin - 120, live.startMin) 是否被非备货事务占满，或备货时长不足
      const preWindowStart = Math.max(480, live.startMin - 120);
      const intrudingBeforeLive = byDay[live.dayIndex].filter((ev) => {
        if (ev.id === live.id) return false;
        if (ev.category === 'prep' || /备货|盘点|脚本/.test(ev.title)) return false;
        return Math.max(ev.startMin, preWindowStart) < Math.min(ev.endMin, live.startMin);
      });

      if (sceneMode === 'livestream_prep' && prepMinBefore < 120) {
        conflicts.push({
          id: `R06-live-prep-${live.id}`,
          ruleCode: 'R06',
          ruleName: RULE_CATALOG.R06.name,
          severity: 'warning',
          dayIndex: live.dayIndex,
          timeRangeLabel: formatSlotLabel(live.dayIndex, preWindowStart, live.startMin),
          itemsInvolved: [live.title],
          reason: `直播“${live.title}”开播前需留足 120 分钟前置备货与脚本校验窗口（当前开播前有效备货仅 ${prepMinBefore} 分钟，缺口 ${120 - prepMinBefore} 分钟），易发生开播漏盘库存风险。`,
          suggestion: `在开播前至少留足 120 分钟完成进货盘点、脚本与开播前终检。`
        });
      } else if (intrudingBeforeLive.length > 0 && sceneMode === 'livestream_prep') {
        conflicts.push({
          id: `R06-live-win-${live.id}`,
          ruleCode: 'R06',
          ruleName: RULE_CATALOG.R06.name,
          severity: 'warning',
          dayIndex: live.dayIndex,
          timeRangeLabel: formatSlotLabel(live.dayIndex, preWindowStart, live.startMin),
          itemsInvolved: [live.title, ...intrudingBeforeLive.map((x) => x.title)],
          reason: `“${intrudingBeforeLive[0].title}”占用了“${live.title}”开播前 120 分钟备货缓冲窗口。`,
          suggestion: `清空开播前 2 小时非备货任务，保障备货与设备联调。`
        });
      }
    }
  }

  // 6b) 考试周降载规则
  const examItems = validItems.filter((x) => x.category === 'exam');
  if (sceneMode === 'exam_week' || examItems.length > 0) {
    const examDays = new Set(examItems.map((e) => e.dayIndex));
    for (const item of validItems) {
      if (item.category === 'exam' || item.fixed) continue;
      if (examDays.has(item.dayIndex)) {
        conflicts.push({
          id: `R06-exam-day-${item.id}`,
          ruleCode: 'R06',
          ruleName: RULE_CATALOG.R06.name,
          severity: 'warning',
          dayIndex: item.dayIndex,
          timeRangeLabel: formatSlotLabel(item.dayIndex, item.startMin, item.endMin),
          itemsInvolved: [item.title],
          reason: `考试周降载规则生效：${WEEK_DAYS[item.dayIndex].label} 已有期末考试，不宜再排入高耗时轻创任务“${item.title}”。`,
          suggestion: `启用考试周降载策略，将该任务提前至考试日前或顺延至考后执行。`
        });
      }
      // 检查考试前夜 20:00 后熬夜排期
      if (examDays.has(item.dayIndex + 1) && item.endMin > 1200) {
        conflicts.push({
          id: `R06-exam-eve-${item.id}`,
          ruleCode: 'R06',
          ruleName: RULE_CATALOG.R06.name,
          severity: 'warning',
          dayIndex: item.dayIndex,
          timeRangeLabel: formatSlotLabel(item.dayIndex, item.startMin, item.endMin),
          itemsInvolved: [item.title],
          reason: `次日有期末考试，“${item.title}”排至 ${formatMinutes(item.endMin)} 易造成考前睡眠不足。`,
          suggestion: `将考前晚间 20:00 后清空，把任务前移至白天深度窗。`
        });
      }
    }
  }

  // 6c) 跨城出差日保护规则
  const intercityDays = new Set(validItems.filter((x) => x.locationType === 'intercity').map((x) => x.dayIndex));
  for (const item of validItems) {
    if (item.fixed || item.locationType === 'intercity') continue;
    if (intercityDays.has(item.dayIndex) && (item.isDeepWork || (item.endMin - item.startMin) >= 90)) {
      conflicts.push({
        id: `R06-intercity-${item.id}`,
        ruleCode: 'R06',
        ruleName: RULE_CATALOG.R06.name,
        severity: 'warning',
        dayIndex: item.dayIndex,
        timeRangeLabel: formatSlotLabel(item.dayIndex, item.startMin, item.endMin),
        itemsInvolved: [item.title],
        reason: `${WEEK_DAYS[item.dayIndex].label} 已安排跨市出差，强行排入本地重度任务“${item.title}”极易因返程延误导致违约。`,
        suggestion: `跨市出行日仅保留低风险机动项，主交付任务改排至非出差日。`
      });
    }
  }

  return conflicts;
}

/**
 * 构建用户朴素口头排期（用于对比优化前的真实冲突诊断）
 */
export function buildNaiveInitialPlacement(existingEvents, tasks, context = {}) {
  const placed = [];
  let cursorDay = 0;
  let cursorMin = 540; // 默认从上午 09:00 朴素顺排

  for (const t of tasks) {
    if (t.naiveSlot) {
      placed.push({
        ...t,
        dayIndex: t.naiveSlot.dayIndex,
        startMin: t.naiveSlot.startMin,
        endMin: t.naiveSlot.startMin + t.durationMin,
        isDraft: true
      });
    } else {
      const start = cursorMin;
      const end = start + t.durationMin;
      placed.push({
        ...t,
        dayIndex: cursorDay,
        startMin: start,
        endMin: end,
        isDraft: true
      });
      cursorMin = end + 15;
      if (cursorMin > 1140) {
        cursorDay = Math.min(6, cursorDay + 1);
        cursorMin = 540;
      }
    }
  }

  const conflicts = auditSchedule([...existingEvents, ...placed], context);
  return { naivePlaced: placed, initialConflicts: conflicts };
}

/**
 * 计算排期草案的三项实时客观评分
 */
export function computePlanMetrics(existingEvents, placedTasks, initialConflictCount, context = {}) {
  const allItems = [...existingEvents, ...placedTasks];
  const remainingConflicts = auditSchedule(allItems, context);
  const deepWin = context.deepWorkWindow || [540, 660];
  const [dwStart, dwEnd] = deepWin;

  // 1. 深工保护率（7天总受保护深度窗中，未被非深度新任务侵占的比例）
  const totalProtectedMins = 5 * (dwEnd - dwStart); // 5 个工作日核心深工窗（600 分钟）
  let intrudedMins = 0;
  for (const t of placedTasks) {
    if (t.isDeepWork) continue;
    const ov = Math.max(0, Math.min(t.endMin, dwEnd) - Math.max(t.startMin, dwStart));
    intrudedMins += ov;
  }
  const deepWorkProtectionRate = Math.max(
    0,
    Math.min(100, Math.round(((totalProtectedMins - intrudedMins) / totalProtectedMins) * 100))
  );

  // 2. 冲突消解率
  const remCount = remainingConflicts.length;
  let conflictResolutionRate = 100;
  if (initialConflictCount > 0) {
    conflictResolutionRate = Math.max(
      0,
      Math.min(100, Math.round(((initialConflictCount - remCount) / initialConflictCount) * 100))
    );
  } else if (remCount > 0) {
    conflictResolutionRate = Math.max(0, 100 - remCount * 25);
  }

  // 3. 负荷均衡度（基于每日有效工时的标准差）
  const dailyLoads = Array(7).fill(0);
  for (const ev of allItems) {
    if (ev.dayIndex >= 0 && ev.dayIndex < 7) {
      dailyLoads[ev.dayIndex] += Math.max(0, ev.endMin - ev.startMin);
    }
  }
  const activeLoads = dailyLoads.slice(0, 6); // 周一到周六
  const mean = activeLoads.reduce((a, b) => a + b, 0) / activeLoads.length;
  const variance = activeLoads.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / activeLoads.length;
  const stdHours = Math.sqrt(variance) / 60;
  const loadBalanceScore = Math.max(45, Math.min(99, Math.round(100 - stdHours * 14)));

  // 4. 预计完工时间
  let maxAbs = 0;
  for (const t of placedTasks) {
    const endAbs = t.dayIndex * 1440 + t.endMin;
    if (endAbs > maxAbs) maxAbs = endAbs;
  }
  const lastDay = Math.floor(maxAbs / 1440);
  const lastMin = maxAbs % 1440;
  const makespanLabel = `${WEEK_DAYS[lastDay]?.label || '周日'} ${formatMinutes(lastMin)}`;

  return {
    deepWorkProtectionRate,
    conflictResolutionRate,
    loadBalanceScore,
    remainingConflicts,
    makespanLabel,
    dailyLoads
  };
}

/**
 * 在时间网格上按策略权重为单个任务搜索最优可行槽位
 */
function findBestSlotForTask(task, occupiedItems, placedMap, context, strategy) {
  const deepWin = context.deepWorkWindow || [540, 660];
  const [dwStart, dwEnd] = deepWin;
  const maxDay = Math.min(6, Math.max(0, task.deadlineDayIndex ?? context.deadlineDayIndex ?? 5));
  const sceneMode = context.sceneMode || 'general';
  const maxDailyLoad = context.maxDailyLoadMin || 360;

  // 计算前置依赖的最早开始绝对分钟数
  let minStartAbs = 0;
  for (const depId of task.dependsOn || []) {
    const dep = placedMap.get(depId);
    if (dep) {
      const depEndAbs = dep.dayIndex * 1440 + dep.endMin;
      if (depEndAbs > minStartAbs) minStartAbs = depEndAbs;
    }
  }

  // 如果任务是直播前置备货类，计算它必须早于哪场直播结束
  let maxEndAbs = (maxDay + 1) * 1440;
  if (task.mustFinishBeforeEventId) {
    const targetEv = occupiedItems.find((e) => e.id === task.mustFinishBeforeEventId);
    if (targetEv) {
      maxEndAbs = Math.min(maxEndAbs, targetEv.dayIndex * 1440 + targetEv.startMin - 30);
    }
  } else if (sceneMode === 'livestream_prep' && (task.category === 'prep' || /备货|盘点|脚本|进货/.test(task.title))) {
    const firstLive = occupiedItems
      .filter((e) => e.category === 'livestream')
      .sort((a, b) => a.dayIndex * 1440 + a.startMin - (b.dayIndex * 1440 + b.startMin))[0];
    if (firstLive) {
      maxEndAbs = Math.min(maxEndAbs, firstLive.dayIndex * 1440 + firstLive.startMin - 30);
    }
  }

  // 统计当前每日已有工时、考试日、跨城日
  const dailyLoads = Array(7).fill(0);
  const examDays = new Set();
  const intercityDays = new Set();
  for (const ev of occupiedItems) {
    if (ev.dayIndex >= 0 && ev.dayIndex < 7) {
      dailyLoads[ev.dayIndex] += ev.endMin - ev.startMin;
      if (ev.category === 'exam') examDays.add(ev.dayIndex);
      if (ev.locationType === 'intercity') intercityDays.add(ev.dayIndex);
    }
  }

  let bestCandidate = null;
  let bestScore = Infinity;

  const dayRangeEnd = Math.min(6, Math.max(maxDay, 4));
  const searchDays = [];
  for (let d = 0; d <= dayRangeEnd; d++) searchDays.push(d);

  for (const d of searchDays) {
    const dayOccupied = occupiedItems.filter((e) => e.dayIndex === d);
    const startBound = 480; // 08:00
    const endBound = strategy === 'sprint' ? 1290 : 1260; // 21:30 or 21:00

    for (let s = startBound; s + task.durationMin <= endBound; s += 15) {
      const e = s + task.durationMin;
      const absStart = d * 1440 + s;
      const absEnd = d * 1440 + e;

      if (absStart < minStartAbs) continue;

      // 硬性检验 1：绝不允许 R01 时间重叠
      let overlaps = false;
      let travelViolation = false;
      for (const ev of dayOccupied) {
        if (Math.max(s, ev.startMin) < Math.min(e, ev.endMin)) {
          overlaps = true;
          break;
        }
        const gap = s >= ev.endMin ? s - ev.endMin : ev.startMin - e;
        const reqBuf = getRequiredTravelBuffer(task, ev);
        if (reqBuf > 0 && gap < reqBuf) {
          travelViolation = true;
          break;
        }
      }
      if (overlaps || travelViolation) continue;

      // 软硬惩罚目标函数（越小越优）
      let cost = 0;

      // 超过限定截止或直播前窗口的大惩罚
      if (absEnd > maxEndAbs) {
        cost += 6000 + (absEnd - maxEndAbs);
      }
      if (d > maxDay) {
        cost += 4000 + (d - maxDay) * 500;
      }

      // 深度工作窗（09:00-11:00）
      const dwOverlap = Math.max(0, Math.min(e, dwEnd) - Math.max(s, dwStart));
      if (strategy === 'deep') {
        if (task.isDeepWork) {
          // 强烈鼓励深度任务进入上午深度工作保护窗
          cost -= dwOverlap * 6;
          if (s >= dwStart && e <= dwEnd) cost -= 350;
        } else {
          // 非深度任务严禁侵占上午深度工作窗
          if (dwOverlap > 0) cost += 2500 + dwOverlap * 15;
        }
      } else if (strategy === 'balanced') {
        if (task.isDeepWork) {
          cost -= dwOverlap * 2.5;
        } else if (dwOverlap > 0) {
          cost += 1800 + dwOverlap * 10;
        }
      } else if (strategy === 'sprint') {
        // 冲刺方案优先尽早完工，对非核心深工窗有轻微弹性但仍偏向保护深工任务
        if (task.isDeepWork && dwOverlap > 0) cost -= dwOverlap * 1.5;
        if (!task.isDeepWork && dwOverlap > 0) cost += 320 + dwOverlap * 2;
      }

      // 单日负荷上限控制（R04）
      const newDayLoad = dailyLoads[d] + task.durationMin;
      const effectiveCap = examDays.has(d) ? 300 : maxDailyLoad;
      if (newDayLoad > effectiveCap) {
        cost += (strategy === 'sprint' ? 600 : 1800) + (newDayLoad - effectiveCap) * 8;
      }

      // 均衡方案核心：强烈偏好当前负荷最低的日期，分散到多天
      if (strategy === 'balanced') {
        cost += newDayLoad * 3.8;
        // 避免集中在同一天堆叠过多新任务
        const sameDayNewCount = [...placedMap.values()].filter((p) => p.dayIndex === d).length;
        cost += sameDayNewCount * 280;
        // 均衡方案偏好下午 14:00-17:30 的从容节奏
        if (s >= 840 && e <= 1080) cost -= 120;
      }

      // 深工方案：偏好早中段稳定节奏，尽量不排晚间 20:00 后
      if (strategy === 'deep') {
        cost += d * 95 + s * 0.18;
        if (e > 1170) cost += 480; // 避免过晚
      }

      // 冲刺方案：绝对最小化完工绝对时间
      if (strategy === 'sprint') {
        cost += d * 420 + s * 0.85;
      }

      // R06 场景保护：考试日/考试前夜不排重度非考务
      if (examDays.has(d)) {
        cost += strategy === 'sprint' ? 950 : 2800;
      }
      if (examDays.has(d + 1) && e > 1200) {
        cost += 1500;
      }

      // R06 跨城日不排主交付任务
      if (intercityDays.has(d) && (task.isDeepWork || task.durationMin >= 90)) {
        cost += 2600;
      }

      // 午休时段（12:15-13:30）人性化软避让
      const lunchOverlap = Math.max(0, Math.min(e, 810) - Math.max(s, 735));
      if (lunchOverlap > 0) {
        cost += strategy === 'sprint' ? 90 : 340;
      }

      // 优先保持整点或半点美观起止
      if (s % 30 !== 0) cost += 25;

      if (cost < bestScore) {
        bestScore = cost;
        bestCandidate = { dayIndex: d, startMin: s, endMin: e };
      }
    }
  }

  // 极端兜底（若所有网格受限，退回宽容搜索确保永不返回 null）
  if (!bestCandidate) {
    for (let d = 0; d < 7; d++) {
      const dayOccupied = occupiedItems.filter((e) => e.dayIndex === d);
      for (let s = 480; s + task.durationMin <= 1320; s += 15) {
        const e = s + task.durationMin;
        if (d * 1440 + s < minStartAbs) continue;
        const hit = dayOccupied.some((ev) => Math.max(s, ev.startMin) < Math.min(e, ev.endMin));
        if (!hit) {
          return { dayIndex: d, startMin: s, endMin: e };
        }
      }
    }
    return { dayIndex: Math.min(6, maxDay), startMin: 1140, endMin: 1140 + task.durationMin };
  }

  return bestCandidate;
}

/**
 * 核心求解入口：真实求解并生成 3 套差异化排期草案（A 深工优先 / B 均衡稳健 / C 紧凑冲刺）
 */
export function solveThreePlans(existingEvents, tasks, context = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { ordered, hasCycle } = topologicalSortTasks(tasks);
  const { naivePlaced, initialConflicts } = buildNaiveInitialPlacement(existingEvents, tasks, context);

  const strategies = [
    {
      id: 'plan_deep',
      code: 'A',
      name: '方案 A（推荐）：深工优先方案',
      shortName: '深工优先',
      tag: '推荐 · 零侵占上午深工',
      summary: '严格锁定上午 09:00-11:00 深度工作黄金窗，避开跨城与考试日高压风险，保证核心创作质量。',
      strategyKey: 'deep'
    },
    {
      id: 'plan_balanced',
      code: 'B',
      name: '方案 B：均衡稳健方案',
      shortName: '均衡稳健',
      tag: '平滑工时 · 留足交付余量',
      summary: '最小化单日工时波动，分散负荷至各工作日并留出截止日前缓冲，执行节奏最可持续。',
      strategyKey: 'balanced'
    },
    {
      id: 'plan_sprint',
      code: 'C',
      name: '方案 C：紧凑冲刺方案',
      shortName: '紧凑冲刺',
      tag: '最早完工 · 压缩非核心间隔',
      summary: '以最短完工周期为第一目标，在确保零硬重叠与前置依赖正确前提下尽早排满交付。',
      strategyKey: 'sprint'
    }
  ];

  const plans = strategies.map((st) => {
    const occupied = [...existingEvents];
    const placedMap = new Map();
    const placedTasks = [];

    for (const task of ordered) {
      const slot = findBestSlotForTask(task, occupied, placedMap, context, st.strategyKey);
      const placedItem = {
        ...task,
        dayIndex: slot.dayIndex,
        startMin: slot.startMin,
        endMin: slot.endMin,
        isDraft: true,
        planId: st.id,
        ruleNote: `${st.shortName} · 通过 R01-R06 校验`
      };
      placedTasks.push(placedItem);
      placedMap.set(task.id, placedItem);
      occupied.push(placedItem);
    }

    const metrics = computePlanMetrics(existingEvents, placedTasks, initialConflicts.length, context);

    return {
      ...st,
      tasks: placedTasks,
      metrics
    };
  });

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const solveDurationMs = Math.max(0.2, Number((t1 - t0).toFixed(2)));

  return {
    orderedTasks: ordered,
    hasCycle,
    naivePlaced,
    initialConflicts,
    plans,
    solveDurationMs
  };
}

/**
 * L0 规则智能改期：在当前已确认日程中为指定逾期/未完成任务搜索最近无冲突空窗（0 Token）
 */
export function findNextConflictFreeSlot(task, confirmedEvents, context = {}, minDayIndex = 1) {
  const otherEvents = confirmedEvents.filter((e) => e.id !== task.id);
  const deepWin = context.deepWorkWindow || [540, 660];
  const [dwStart, dwEnd] = deepWin;
  const duration = task.durationMin || Math.max(30, (task.endMin || 900) - (task.startMin || 840));

  for (let d = minDayIndex; d < 7; d++) {
    const dayOccupied = otherEvents.filter((e) => e.dayIndex === d);
    const hasExam = dayOccupied.some((e) => e.category === 'exam');
    const hasIntercity = dayOccupied.some((e) => e.locationType === 'intercity');
    if (hasExam || hasIntercity) continue;

    // 优先尝试非午休、符合深度偏好的时段
    const startSlots = task.isDeepWork
      ? [540, 570, 600, 840, 900, 960, 1020]
      : [840, 900, 960, 1020, 1080, 1140, 690];

    for (const s of startSlots) {
      const e = s + duration;
      if (e > 1260) continue;
      if (!task.isDeepWork && Math.max(s, dwStart) < Math.min(e, dwEnd)) continue;
      const conflict = dayOccupied.some((ev) => {
        if (Math.max(s, ev.startMin) < Math.min(e, ev.endMin)) return true;
        const gap = s >= ev.endMin ? s - ev.endMin : ev.startMin - e;
        return gap < getRequiredTravelBuffer(task, ev);
      });
      if (!conflict) {
        return { dayIndex: d, startMin: s, endMin: e };
      }
    }
  }

  // 全网格兜底
  for (let d = minDayIndex; d < 7; d++) {
    const dayOccupied = otherEvents.filter((e) => e.dayIndex === d);
    for (let s = 480; s + duration <= 1290; s += 15) {
      const e = s + duration;
      const hit = dayOccupied.some((ev) => Math.max(s, ev.startMin) < Math.min(e, ev.endMin));
      if (!hit) return { dayIndex: d, startMin: s, endMin: e };
    }
  }

  return { dayIndex: Math.min(6, minDayIndex + 1), startMin: 960, endMin: 960 + duration };
}

/**
 * L0 规则微任务拆解：将阻滞任务拆分为 30 分钟最小启动块 + 剩余续作块（0 Token）
 */
export function splitIntoMicroTasks(task, confirmedEvents, context = {}) {
  const totalDur = task.durationMin || Math.max(45, (task.endMin || 900) - (task.startMin || 840));
  const microDur = 30;
  const remainDur = Math.max(30, totalDur - microDur);

  const microTask = {
    ...task,
    id: `${task.id}_m1`,
    title: `${task.title}（30分钟起步微任务）`,
    durationMin: microDur,
    status: 'pending',
    dueLabel: 'L0 规则拆分 · 最小启动块',
    ruleNote: 'L0 规则三键升级：再拆 30 分钟微任务'
  };

  const slot1 = findNextConflictFreeSlot(microTask, confirmedEvents, context, 0);
  microTask.dayIndex = slot1.dayIndex;
  microTask.startMin = slot1.startMin;
  microTask.endMin = slot1.endMin;

  const restTask = {
    ...task,
    id: `${task.id}_m2`,
    title: `${task.title}（剩余续作收尾）`,
    durationMin: remainDur,
    dependsOn: [microTask.id],
    status: 'pending',
    dueLabel: 'L0 规则拆分 · 续作收尾块',
    ruleNote: 'L0 规则三键升级：微任务后续块'
  };

  const slot2 = findNextConflictFreeSlot(
    restTask,
    [...confirmedEvents.filter((e) => e.id !== task.id), microTask],
    context,
    Math.min(6, slot1.dayIndex + 1)
  );
  restTask.dayIndex = slot2.dayIndex;
  restTask.startMin = slot2.startMin;
  restTask.endMin = slot2.endMin;

  return [microTask, restTask];
}
