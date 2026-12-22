// 中文自然语言意图与约束抽取引擎 + ≤2 轮定向澄清状态机 + 动态 DAG 任务拆解器

import { WEEK_DAYS } from './config.js';

const DAY_MAP = {
  '一': 0, '二': 1, '三': 2, '四': 3, '五': 4, '六': 5, '日': 6, '天': 6
};

/**
 * 解析中文自然语言中的时间、地点、固定活动、深度工作与场景特征
 */
export function extractConstraints(text) {
  const raw = (text || '').trim();
  const constraints = {
    rawText: raw,
    hasDeadline: false,
    deadlineDayIndex: 4, // 默认周五
    deadlineLabel: '未指定',
    hasConstraints: false,
    locations: [],
    hasIntercity: false,
    hasLocalTravel: false,
    protectDeepWork: false,
    deepWorkWindow: [540, 660], // 09:00-11:00
    fixedActivities: [],
    sceneMode: 'general',
    domain: 'general'
  };

  // 1. 截止时间抽取
  if (/下周[一二三四五六日天]/.test(raw)) {
    const m = raw.match(/下周([一二三四五六日天])/);
    constraints.hasDeadline = true;
    constraints.deadlineDayIndex = 5; // 下周初交付，本周六前完成全部主工序
    constraints.deadlineLabel = `下周${m[1]}前（本周内完成核心排期）`;
  } else if (/本周([一二三四五六日天])|这周([一二三四五六日天])|周([一二三四五六日天])前/.test(raw)) {
    const m = raw.match(/(?:本周|这周)?周([一二三四五六日天])(?:前|之前|截止)?/);
    if (m) {
      constraints.hasDeadline = true;
      constraints.deadlineDayIndex = DAY_MAP[m[1]] ?? 4;
      constraints.deadlineLabel = `本周${m[1]}前`;
    }
  } else if (/明天/.test(raw) && /前|交|完|直播|进货/.test(raw)) {
    constraints.hasDeadline = true;
    constraints.deadlineDayIndex = /周六/.test(raw) ? 5 : (/后天/.test(raw) ? 2 : 1);
    constraints.deadlineLabel = /周六/.test(raw) ? '本周六前' : (/后天/.test(raw) ? '后天（周三）前' : '明天（周二）前');
  } else if (/后天/.test(raw)) {
    constraints.hasDeadline = true;
    constraints.deadlineDayIndex = 2;
    constraints.deadlineLabel = '后天（周三）前';
  } else if (/今天|今晚/.test(raw)) {
    constraints.hasDeadline = true;
    constraints.deadlineDayIndex = 0;
    constraints.deadlineLabel = '今日内';
  } else if (/下个月|月底|三[天日]内|两[天日]内/.test(raw)) {
    constraints.hasDeadline = true;
    constraints.deadlineDayIndex = /两/.test(raw) ? 2 : (/三/.test(raw) ? 3 : 5);
    constraints.deadlineLabel = raw.match(/(下个月|月底|三[天日]内|两[天日]内)/)[1];
  } else if (/周([一二三四五六日天])/.test(raw)) {
    const m = raw.match(/周([一二三四五六日天])/);
    constraints.hasDeadline = true;
    constraints.deadlineDayIndex = Math.max(2, DAY_MAP[m[1]] ?? 4);
    constraints.deadlineLabel = `本周${m[1]}关联节点`;
  }

  // 2. 地点与跨城识别
  const intercityMatches = raw.match(/中卫|固原|吴忠|石嘴山|跨市|跨城|出差|外地|兰州|西安/g);
  if (intercityMatches) {
    constraints.hasIntercity = true;
    constraints.hasConstraints = true;
    constraints.locations.push(...new Set(intercityMatches));
  }
  const localMatches = raw.match(/银川|兴庆区|金凤区|西夏区|批发市场|到店|门店|园区|踩点|校园|客户处|餐厅|餐饮店/g);
  if (localMatches) {
    constraints.hasLocalTravel = true;
    constraints.hasConstraints = true;
    constraints.locations.push(...new Set(localMatches));
  }

  // 3. 深度工作偏好
  if (/深度工作|上午.*留|别挤占上午|不要占上午|09:00|9点到11点|专注时段/.test(raw)) {
    constraints.protectDeepWork = true;
    constraints.hasConstraints = true;
  }

  // 4. 固定活动识别
  const activityPatterns = [
    { regex: /直播/, label: '直播场次', type: 'livestream' },
    { regex: /考试|期末/, label: '期末考试', type: 'exam' },
    { regex: /兼职/, label: '兼职排班', type: 'parttime' },
    { regex: /进货|批发/, label: '市场进货', type: 'local_errand' },
    { regex: /看样|到店/, label: '客户到店看样', type: 'client' },
    { regex: /彩排|路演/, label: '路演彩排', type: 'rehearsal' },
    { regex: /拍摄|精修|菜单/, label: '菜单拍摄交付', type: 'shooting' },
    { regex: /开会|例会|汇报|答辩/, label: '会议汇报', type: 'meeting' },
    { regex: /出差|中卫/, label: '跨市出差', type: 'intercity' }
  ];

  for (const p of activityPatterns) {
    if (p.regex.test(raw)) {
      constraints.fixedActivities.push(p.label);
      if (['livestream', 'exam', 'parttime', 'intercity', 'rehearsal', 'client'].includes(p.type)) {
        constraints.hasConstraints = true;
      }
    }
  }

  // 5. 场景模式与领域归类
  if (/菜单|拍摄|餐饮|精修/.test(raw)) {
    constraints.domain = 'opc_shooting';
    constraints.sceneMode = constraints.hasIntercity ? 'opc_intercity' : 'opc_shooting';
  } else if (/考试|互联网\+|路演|论文|答辩|兼职/.test(raw)) {
    constraints.domain = 'student_exam';
    constraints.sceneMode = 'exam_week';
  } else if (/进货|备货|带货|看样|门店|库存|批发/.test(raw)) {
    constraints.domain = 'merchant_live';
    constraints.sceneMode = 'livestream_prep';
  } else if (/方案|策划|报告|PPT|汇报|合同|产品/.test(raw)) {
    constraints.domain = 'proposal_writing';
    constraints.sceneMode = constraints.hasIntercity ? 'opc_intercity' : 'general';
  } else if (/开发|上线|测试|代码|系统|智能体|部署/.test(raw)) {
    constraints.domain = 'tech_delivery';
    constraints.sceneMode = constraints.hasIntercity ? 'opc_intercity' : 'general';
  } else {
    constraints.domain = 'custom_goal';
    constraints.sceneMode = constraints.hasIntercity ? 'opc_intercity' : 'general';
  }

  return constraints;
}

/**
 * 槽位完整度检查与 ≤2 轮定向澄清追问生成
 */
export function evaluateClarificationNeed(mergedText, currentRound = 0) {
  const c = extractConstraints(mergedText);

  // 硬上限：最多 2 轮澄清，第 2 轮后无论如何直接进入排期求解
  if (currentRound >= 2) {
    if (!c.hasDeadline) {
      c.deadlineDayIndex = 4;
      c.deadlineLabel = '默认本周五前';
    }
    c.protectDeepWork = true;
    return { needsClarification: false, constraints: c };
  }

  if (!c.hasDeadline) {
    return {
      needsClarification: true,
      round: currentRound + 1,
      missingSlot: 'deadline',
      question: `已理解你的目标。为避免排期越界，请补充该目标的**最终截止时间**（第 ${currentRound + 1}/2 轮定向澄清）：`,
      quickReplies: [
        '本周五 18:00 前必须交付',
        '本周三下午前完成初稿',
        '下周三前完成全部交付'
      ],
      constraints: c
    };
  }

  if (!c.hasConstraints) {
    return {
      needsClarification: true,
      round: currentRound + 1,
      missingSlot: 'constraints',
      question: `已锁定截止时间（${c.deadlineLabel}）。还需确认一项关键约束以便规则引擎做冲突避让（第 ${currentRound + 1}/2 轮定向澄清）：`,
      quickReplies: [
        '上午 09:00-11:00 留给深度工作，其余时段可灵活安排',
        '周四需跨城去中卫出差，请留足 120 分钟往返缓冲',
        '无额外固定约束，按每日不超过 6 小时均衡排期即可'
      ],
      constraints: c
    };
  }

  return { needsClarification: false, constraints: c };
}

/**
 * 动态 DAG 任务拆解器：为 3 类典型场景及任意自定义中文目标生成带前置依赖的 4-6 项子任务
 */
export function decomposeGoalToTasks(constraints, existingEvents = []) {
  const deadline = Math.min(6, Math.max(1, constraints.deadlineDayIndex || 4));
  const raw = constraints.rawText || '';

  // 场景 1：银川 OPC 餐饮菜单拍摄 + 直播 + 中卫跨城
  if (constraints.domain === 'opc_shooting') {
    return [
      {
        id: 't_opc_1',
        title: '餐饮门店实地踩点与菜品布景沟通',
        durationMin: 90,
        location: '兴庆区餐饮门店',
        locationType: 'local',
        category: 'field',
        isDeepWork: false,
        priority: 1,
        dependsOn: [],
        deadlineDayIndex: Math.min(deadline, 2),
        // 朴素初排故意落在周二上午 09:30（触发 R03 侵占深度工作）
        naiveSlot: { dayIndex: 1, startMin: 570 }
      },
      {
        id: 't_opc_2',
        title: '分镜脚本与灯光器材清单编排',
        durationMin: 90,
        location: '工作室',
        locationType: 'base',
        category: 'deep_work',
        isDeepWork: true,
        priority: 1,
        dependsOn: ['t_opc_1'],
        deadlineDayIndex: Math.min(deadline, 2),
        // 朴素初排早于踩点结束（触发 R05 依赖倒挂）
        naiveSlot: { dayIndex: 1, startMin: 540 }
      },
      {
        id: 't_opc_3',
        title: '到店正式菜单实拍（全套菜品）',
        durationMin: 150,
        location: '兴庆区餐饮门店',
        locationType: 'local',
        category: 'shooting',
        isDeepWork: true,
        priority: 1,
        dependsOn: ['t_opc_2'],
        deadlineDayIndex: Math.min(deadline, 4),
        // 朴素初排撞上周四中卫出差（触发 R01 + R02 + R06）
        naiveSlot: { dayIndex: 3, startMin: 840 }
      },
      {
        id: 't_opc_4',
        title: '直播专场选品脚本与引流话术准备',
        durationMin: 90,
        location: '工作室',
        locationType: 'base',
        category: 'prep',
        isDeepWork: false,
        priority: 2,
        dependsOn: [],
        deadlineDayIndex: 1,
        // 朴素初排压在周二直播前与深工窗冲突
        naiveSlot: { dayIndex: 1, startMin: 1080 }
      },
      {
        id: 't_opc_5',
        title: '菜单成片深度精修与调色排版',
        durationMin: 120,
        location: '工作室',
        locationType: 'base',
        category: 'deep_work',
        isDeepWork: true,
        priority: 2,
        dependsOn: ['t_opc_3'],
        deadlineDayIndex: Math.min(deadline, 5),
        // 朴素初排放在周四晚间紧接中卫返程（触发 R02 跨城 120 分钟缓冲不足 + R04 过载）
        naiveSlot: { dayIndex: 3, startMin: 1020 }
      },
      {
        id: 't_opc_6',
        title: '客户终稿确认与源文件打包交付',
        durationMin: 60,
        location: '工作室',
        locationType: 'base',
        category: 'delivery',
        isDeepWork: false,
        priority: 3,
        dependsOn: ['t_opc_5'],
        deadlineDayIndex: Math.min(deadline, 5),
        naiveSlot: { dayIndex: 4, startMin: 570 }
      }
    ];
  }

  // 场景 2：银川高校大学生轻创业者（考试周降载 + 互联网+路演 + 兼职）
  if (constraints.domain === 'student_exam') {
    return [
      {
        id: 't_stu_1',
        title: '路演核心痛点与商业数据资料梳理',
        durationMin: 90,
        location: '图书馆',
        locationType: 'base',
        category: 'deep_work',
        isDeepWork: true,
        priority: 1,
        dependsOn: [],
        deadlineDayIndex: 1,
        naiveSlot: { dayIndex: 0, startMin: 870 } // 撞周一专业课 R01
      },
      {
        id: 't_stu_2',
        title: '互联网+路演初稿撰写与财务页核算',
        durationMin: 120,
        location: '图书馆',
        locationType: 'base',
        category: 'deep_work',
        isDeepWork: true,
        priority: 1,
        dependsOn: ['t_stu_1'],
        deadlineDayIndex: 3,
        // 朴素初排放在周二夜里到 21:30 考前熬夜（触发 R06 考试周考前降载）
        naiveSlot: { dayIndex: 1, startMin: 1140 }
      },
      {
        id: 't_stu_3',
        title: '答辩 PPT 视觉排版与核心图表制作',
        durationMin: 120,
        location: '创客空间',
        locationType: 'local',
        category: 'deep_work',
        isDeepWork: true,
        priority: 2,
        dependsOn: ['t_stu_2'],
        deadlineDayIndex: 4,
        // 朴素初排放在周三考试日（触发 R06 考试周降载 + R04 单日负荷过载）
        naiveSlot: { dayIndex: 2, startMin: 1020 }
      },
      {
        id: 't_stu_4',
        title: '路演逐字稿精修与模拟问答演练',
        durationMin: 60,
        location: '宿舍/自习室',
        locationType: 'base',
        category: 'prep',
        isDeepWork: false,
        priority: 2,
        dependsOn: ['t_stu_3'],
        deadlineDayIndex: 4,
        // 朴素初排侵占周五上午深度工作（触发 R03）
        naiveSlot: { dayIndex: 4, startMin: 570 }
      },
      {
        id: 't_stu_5',
        title: '路演材料终审与系统提交归档',
        durationMin: 45,
        location: '宿舍/自习室',
        locationType: 'base',
        category: 'delivery',
        isDeepWork: false,
        priority: 3,
        dependsOn: ['t_stu_4'],
        deadlineDayIndex: 4,
        naiveSlot: { dayIndex: 4, startMin: 540 } // 晚于 t_stu_4 导致 R05
      }
    ];
  }

  // 场景 3：银川商圈小微商户主（进货 + 直播备货 120min + 客户看样）
  if (constraints.domain === 'merchant_live') {
    return [
      {
        id: 't_mer_1',
        title: '兴庆批发市场实地采买进货',
        durationMin: 120,
        location: '兴庆批发市场',
        locationType: 'local',
        category: 'field',
        isDeepWork: false,
        priority: 1,
        dependsOn: [],
        deadlineDayIndex: 1,
        // 朴素初排侵占周二上午深工窗（R03）
        naiveSlot: { dayIndex: 1, startMin: 540 }
      },
      {
        id: 't_mer_2',
        title: '门店货品清点、SKU 上架与库存盘点',
        durationMin: 90,
        location: '兴庆区门店',
        locationType: 'base',
        category: 'prep',
        isDeepWork: false,
        priority: 1,
        dependsOn: ['t_mer_1'],
        deadlineDayIndex: 2,
        // 朴素初排紧贴进货仅间隔 10 分钟（触发 R02 同城 30 分钟出行缓冲不足）
        naiveSlot: { dayIndex: 1, startMin: 670 }
      },
      {
        id: 't_mer_3',
        title: '直播带货核心脚本与爆款福利机制撰写',
        durationMin: 90,
        location: '兴庆区门店',
        locationType: 'base',
        category: 'deep_work',
        isDeepWork: true,
        priority: 1,
        dependsOn: ['t_mer_2'],
        deadlineDayIndex: 2,
        // 朴素初排放在直播后半程（触发 R05/R06 直播前备货不足 120 分钟）
        naiveSlot: { dayIndex: 2, startMin: 1170 }
      },
      {
        id: 't_mer_4',
        title: '直播间灯光机位联调与开播前备货终检',
        durationMin: 60,
        location: '兴庆区门店直播角',
        locationType: 'base',
        category: 'prep',
        isDeepWork: false,
        priority: 2,
        dependsOn: ['t_mer_3'],
        deadlineDayIndex: 2,
        naiveSlot: { dayIndex: 2, startMin: 1200 } // 撞 20:00 开播（R01）
      },
      {
        id: 't_mer_5',
        title: '客户周六到店看样样品陈列与报价单准备',
        durationMin: 60,
        location: '兴庆区门店',
        locationType: 'base',
        category: 'prep',
        isDeepWork: false,
        priority: 3,
        dependsOn: ['t_mer_2'],
        deadlineDayIndex: 4,
        naiveSlot: { dayIndex: 5, startMin: 600 } // 撞周六 10:00 客户看样（R01）
      }
    ];
  }

  // 场景 4：产品方案 / 策划 / 汇报材料撰写（含欠约束澄清后触发）
  if (constraints.domain === 'proposal_writing') {
    const topicMatch = raw.match(/安排(?:一下)?(.{2,16})/);
    const topic = topicMatch ? topicMatch[1].replace(/[，。,；;!！?？].*$/, '').trim() : '产品方案';
    return [
      {
        id: 't_prop_1',
        title: `${topic}核心需求与业务数据梳理`,
        durationMin: 90,
        location: '工作室',
        locationType: 'base',
        category: 'deep_work',
        isDeepWork: true,
        priority: 1,
        dependsOn: [],
        deadlineDayIndex: Math.max(1, deadline - 2),
        naiveSlot: { dayIndex: 0, startMin: 660 } // 靠近周一例会
      },
      {
        id: 't_prop_2',
        title: `${topic}框架设计与正文深度撰写`,
        durationMin: 120,
        location: '工作室',
        locationType: 'base',
        category: 'deep_work',
        isDeepWork: true,
        priority: 1,
        dependsOn: ['t_prop_1'],
        deadlineDayIndex: Math.max(2, deadline - 1),
        naiveSlot: { dayIndex: 3, startMin: 660 } // 若有周四中卫则直接冲突
      },
      {
        id: 't_prop_3',
        title: `汇报视觉图表与关键案例整理`,
        durationMin: 90,
        location: '工作室',
        locationType: 'base',
        category: 'deep_work',
        isDeepWork: true,
        priority: 2,
        dependsOn: ['t_prop_2'],
        deadlineDayIndex: deadline,
        naiveSlot: { dayIndex: 1, startMin: 540 } // 倒挂 R05
      },
      {
        id: 't_prop_4',
        title: `客户汇报演练与终稿导出交付`,
        durationMin: 60,
        location: '工作室',
        locationType: 'base',
        category: 'delivery',
        isDeepWork: false,
        priority: 3,
        dependsOn: ['t_prop_3'],
        deadlineDayIndex: deadline,
        naiveSlot: { dayIndex: deadline, startMin: 570 } // 侵占深工窗 R03
      }
    ];
  }

  // 场景 5：通用任意中文自然语言目标动态拆解
  const cleanGoal = raw
    .replace(/(下周|本周|这周|明天|后天|今天|周[一二三四五六日天]前?)/g, '')
    .replace(/上午.*深度工作.*|别挤占.*|请帮我|帮我|安排一下|我要|计划/g, '')
    .replace(/[，。,；;!！?？]/g, ' ')
    .trim()
    .slice(0, 18) || '核心业务目标';

  const hasField = constraints.hasLocalTravel || constraints.hasIntercity;

  return [
    {
      id: 't_gen_1',
      title: `“${cleanGoal}”目标范围确认与资料收集`,
      durationMin: 60,
      location: '工作室',
      locationType: 'base',
      category: 'prep',
      isDeepWork: false,
      priority: 1,
      dependsOn: [],
      deadlineDayIndex: Math.max(1, deadline - 2),
      naiveSlot: { dayIndex: 0, startMin: 570 } // R03
    },
    {
      id: 't_gen_2',
      title: `“${cleanGoal}”核心主体内容深度执行`,
      durationMin: 120,
      location: hasField ? '银川客户现场' : '工作室',
      locationType: hasField ? 'local' : 'base',
      category: 'deep_work',
      isDeepWork: true,
      priority: 1,
      dependsOn: ['t_gen_1'],
      deadlineDayIndex: Math.max(2, deadline - 1),
      naiveSlot: { dayIndex: Math.min(3, deadline), startMin: 630 }
    },
    {
      id: 't_gen_3',
      title: `“${cleanGoal}”质量校对与细节打磨`,
      durationMin: 90,
      location: '工作室',
      locationType: 'base',
      category: 'deep_work',
      isDeepWork: true,
      priority: 2,
      dependsOn: ['t_gen_2'],
      deadlineDayIndex: deadline,
      naiveSlot: { dayIndex: Math.min(3, deadline), startMin: 760 }
    },
    {
      id: 't_gen_4',
      title: `“${cleanGoal}”最终交付验收与归档`,
      durationMin: 45,
      location: '工作室',
      locationType: 'base',
      category: 'delivery',
      isDeepWork: false,
      priority: 3,
      dependsOn: ['t_gen_3'],
      deadlineDayIndex: deadline,
      naiveSlot: { dayIndex: deadline, startMin: 540 }
    }
  ];
}

export function formatConstraintsBadges(c) {
  const badges = [];
  badges.push({ label: `截止：${c.deadlineLabel}`, type: 'teal' });
  if (c.protectDeepWork) {
    badges.push({ label: '深度工作保护：09:00-11:00', type: 'mint' });
  }
  if (c.hasIntercity) {
    badges.push({ label: '跨城缓冲：≥120 分钟', type: 'amber' });
  } else if (c.hasLocalTravel) {
    badges.push({ label: '同城移动缓冲：≥30 分钟', type: 'amber' });
  }
  if (c.sceneMode === 'exam_week') {
    badges.push({ label: '场景规则：考试周自动降载', type: 'purple' });
  } else if (c.sceneMode === 'livestream_prep') {
    badges.push({ label: '场景规则：直播前 120m 备货窗', type: 'purple' });
  }
  for (const act of c.fixedActivities.slice(0, 3)) {
    badges.push({ label: `约束：${act}`, type: 'slate' });
  }
  return badges;
}
