// 澄时智能日程助手核心配置、评审账号、宁夏典型场景与算力套餐参数

export const AUTH_ACCOUNTS = {
  judge_nx2026: {
    password: 'ChengShi@2026',
    displayName: '大赛评审专家',
    role: '官方评审账号',
    community: '2026 宁夏算力+AI Agent 应用创新大赛',
    defaultPlan: 'pro'
  },
  opc_yinchuan: {
    password: 'ChengShi@2026',
    displayName: '林清远（银川 OPC 主理人）',
    role: '龙虾 AI-OPC 社区试点账号',
    community: '银川兴庆区宁夏人工智能创新生态产业园',
    defaultPlan: 'basic'
  }
};

export const WEEK_DAYS = [
  { index: 0, label: '周一', short: '一', dateStr: '12/28', isoDate: '2026-12-28' },
  { index: 1, label: '周二', short: '二', dateStr: '12/29', isoDate: '2026-12-29' },
  { index: 2, label: '周三', short: '三', dateStr: '12/30', isoDate: '2026-12-30' },
  { index: 3, label: '周四', short: '四', dateStr: '12/31', isoDate: '2026-12-31' },
  { index: 4, label: '周五', short: '五', dateStr: '01/01', isoDate: '2027-01-01' },
  { index: 5, label: '周六', short: '六', dateStr: '01/02', isoDate: '2027-01-02' },
  { index: 6, label: '周日', short: '日', dateStr: '01/03', isoDate: '2027-01-03' }
];

export const CARRIERS = {
  xingchen: {
    id: 'xingchen',
    name: '电信星辰',
    fullName: '中国电信星辰大模型（宁夏智算节点，意向接入）',
    fastModel: 'TeleChat-Lite-12B',
    planModel: 'TeleChat-Pro-35B',
    fastPricePerMillion: 0.9,
    planPricePerMillion: 3.2,
    latencyMs: [180, 620]
  },
  jiutian: {
    id: 'jiutian',
    name: '移动九天',
    fullName: '中国移动九天大模型（西部算力枢纽，意向接入）',
    fastModel: 'Jiutian-Fast-13B',
    planModel: 'Jiutian-Plan-70B',
    fastPricePerMillion: 1.0,
    planPricePerMillion: 3.6,
    latencyMs: [210, 680]
  },
  yuanjing: {
    id: 'yuanjing',
    name: '联通元景',
    fullName: '中国联通元景大模型（银川算力中心，意向接入）',
    fastModel: 'Yuanjing-Mini-7B',
    planModel: 'Yuanjing-Reasoning-34B',
    fastPricePerMillion: 0.85,
    planPricePerMillion: 3.0,
    latencyMs: [195, 640]
  }
};

export const LLM_PRESETS = {
  xingchen: {
    label: '电信星辰（OpenAI 兼容）',
    endpoint: 'https://api.teleai.com.cn/v1/chat/completions',
    model: 'telechat-pro'
  },
  jiutian: {
    label: '移动九天（OpenAI 兼容）',
    endpoint: 'https://jiutian.10086.cn/v1/chat/completions',
    model: 'jiutian-plan'
  },
  yuanjing: {
    label: '联通元景（OpenAI 兼容）',
    endpoint: 'https://api.yuanjing.chinaunicom.cn/v1/chat/completions',
    model: 'yuanjing-34b'
  },
  deepseek: {
    label: 'DeepSeek',
    endpoint: 'https://api.deepseek.com/v1/chat/completions',
    model: 'deepseek-chat'
  },
  qwen: {
    label: '通义千问 DashScope',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    model: 'qwen-plus'
  }
};

export const SUBSCRIPTION_PLANS = {
  basic: {
    id: 'basic',
    name: '基础版',
    priceCny: 29,
    quotaTokens: 3000000,
    quotaLabel: '300 万 Token / 月',
    badge: '个人轻创',
    desc: '自然语言拆解、本地排期规则冲突检查、单日历确认写入与日终复盘'
  },
  pro: {
    id: 'pro',
    name: '专业版',
    priceCny: 79,
    quotaTokens: 10000000,
    quotaLabel: '1,000 万 Token / 月',
    badge: '高频主理人',
    desc: '含跨周多条件规划、上午专注保护、多场景规则包与优先算力通道'
  },
  pilot50: {
    id: 'pilot50',
    name: '50 人试点包',
    priceCny: 0,
    quotaTokens: 1500000,
    quotaLabel: '150 万 Token 上限 / 人',
    badge: '银川 OPC 社区试点',
    desc: '银川兴庆区龙虾 AI-OPC 社区 50 人标杆试点，额度用完自动切回规则保护防扣费'
  }
};

export const RULE_CATALOG = {
  overlap: {
    code: 'overlap',
    name: '时间重叠检查',
    severity: 'critical',
    desc: '检查同一时间段内的硬性撞车，避免同时安排两件事'
  },
  travel_buffer: {
    code: 'travel_buffer',
    name: '通勤缓冲检查',
    severity: 'warning',
    desc: '银川往返中卫等跨市出行预留 120 分钟通勤，同城外出预留 30 分钟通勤'
  },
  focus_window: {
    code: 'focus_window',
    name: '上午专注保护',
    severity: 'warning',
    desc: '守住上午 09:00-11:00 连续专注时间，避免琐碎杂务挤占'
  },
  daily_limit: {
    code: 'daily_limit',
    name: '每日工时上限',
    severity: 'warning',
    desc: '单日有效工作安排不超过 6 小时（考试周减负模式不超过 5 小时）'
  },
  task_order: {
    code: 'task_order',
    name: '任务先后顺序',
    severity: 'critical',
    desc: '按前置步骤先后顺序校验排期，避免前置还没做完就排后续步骤'
  },
  scene_rule: {
    code: 'scene_rule',
    name: '场景专属规则',
    severity: 'warning',
    desc: '考试周自动减轻重度任务安排；电商直播开播前预留 120 分钟备货时间'
  }
};

export const SCENARIO_PRESETS = {
  opc_yinchuan: {
    id: 'opc_yinchuan',
    chipTitle: '银川 OPC 主理人',
    chipSub: '拍摄交付 + 直播 + 跨城中卫',
    persona: '兴庆区龙虾 AI-OPC 社区内容与本地生活主理人',
    sceneMode: 'opc_intercity',
    prompt: '下周三前把银川某餐饮店的菜单拍摄交付，这周还有两场直播，周四要去中卫出差，上午 09:00-11:00 留给深度工作别挤占。',
    deepWorkWindow: [540, 660], // 09:00 - 11:00
    existingEvents: [
      {
        id: 'evt_opc_1',
        title: '园区 OPC 晨间对接会',
        dayIndex: 0,
        startMin: 690, // 11:30（与 09:00-11:00 间隔 30 分钟，满足同城通勤缓冲）
        endMin: 735,   // 12:15
        location: '兴庆区园区',
        locationType: 'local',
        category: 'meeting',
        isDeepWork: false,
        fixed: true
      },
      {
        id: 'evt_opc_2',
        title: '品牌短视频专注剪辑',
        dayIndex: 0,
        startMin: 540, // 09:00
        endMin: 660,   // 11:00
        location: '工作室',
        locationType: 'base',
        category: 'deep_work',
        isDeepWork: true,
        fixed: true
      },
      {
        id: 'evt_opc_3',
        title: '本地生活专场直播（第一场）',
        dayIndex: 1,
        startMin: 1170, // 19:30
        endMin: 1290,   // 21:30
        location: '工作室直播间',
        locationType: 'base',
        category: 'livestream',
        isDeepWork: false,
        fixed: true
      },
      {
        id: 'evt_opc_4',
        title: '中卫西部云基地客户驻场出差',
        dayIndex: 3,
        startMin: 600, // 10:00
        endMin: 960,   // 16:00
        location: '中卫市',
        locationType: 'intercity',
        category: 'travel',
        isDeepWork: false,
        fixed: true
      },
      {
        id: 'evt_opc_5',
        title: '餐饮联名专场直播（第二场）',
        dayIndex: 4,
        startMin: 1170, // 19:30
        endMin: 1290,   // 21:30
        location: '工作室直播间',
        locationType: 'base',
        category: 'livestream',
        isDeepWork: false,
        fixed: true
      }
    ],
    overdueSeedTask: {
      id: 'task_seed_opc',
      title: '餐饮门店拍摄道具清点与布光单确认',
      dayIndex: 0,
      startMin: 840, // 14:00
      endMin: 930,   // 15:30
      durationMin: 90,
      location: '工作室',
      locationType: 'base',
      category: 'prep',
      isDeepWork: false,
      status: 'overdue',
      dueLabel: '今日 15:30 已临期未勾选',
      dependsOn: []
    }
  },
  student_nx: {
    id: 'student_nx',
    chipTitle: '银川高校轻创业者',
    chipSub: '考试周减负 + 路演 + 兼职',
    persona: '银川高校轻创团队课赛企并行学生主理人',
    sceneMode: 'exam_week',
    prompt: '本周五前要交互联网+路演初稿和答辩 PPT，周三有两门期末考试，周六早班兼职，周二下午小组彩排别被占，上午留专注时段。',
    deepWorkWindow: [540, 660],
    existingEvents: [
      {
        id: 'evt_stu_1',
        title: '专业必修课：数据结构',
        dayIndex: 0,
        startMin: 840, // 14:00
        endMin: 960,   // 16:00
        location: '校园教学楼',
        locationType: 'local',
        category: 'class',
        isDeepWork: false,
        fixed: true
      },
      {
        id: 'evt_stu_2',
        title: '互联网+路演小组线下彩排',
        dayIndex: 1,
        startMin: 870, // 14:30
        endMin: 990,   // 16:30
        location: '大学创客空间',
        locationType: 'local',
        category: 'rehearsal',
        isDeepWork: false,
        fixed: true
      },
      {
        id: 'evt_stu_3',
        title: '期末考试：人工智能导论',
        dayIndex: 2,
        startMin: 540, // 09:00
        endMin: 660,   // 11:00
        location: '校园考场',
        locationType: 'local',
        category: 'exam',
        isDeepWork: false,
        fixed: true
      },
      {
        id: 'evt_stu_4',
        title: '期末考试：概率论与数理统计',
        dayIndex: 2,
        startMin: 840, // 14:00
        endMin: 960,   // 16:00
        location: '校园考场',
        locationType: 'local',
        category: 'exam',
        isDeepWork: false,
        fixed: true
      },
      {
        id: 'evt_stu_5',
        title: '周六咖啡馆早班兼职',
        dayIndex: 5,
        startMin: 510, // 08:30
        endMin: 750,   // 12:30
        location: '金凤区商圈',
        locationType: 'local',
        category: 'parttime',
        isDeepWork: false,
        fixed: true
      }
    ],
    overdueSeedTask: {
      id: 'task_seed_stu',
      title: '商业计划书竞品数据表整理',
      dayIndex: 0,
      startMin: 1020, // 17:00
      endMin: 1110,   // 18:30
      durationMin: 90,
      location: '图书馆',
      locationType: 'base',
      category: 'deep_work',
      isDeepWork: true,
      status: 'overdue',
      dueLabel: '今日 18:30 已临期未勾选',
      dependsOn: []
    }
  },
  merchant_yc: {
    id: 'merchant_yc',
    chipTitle: '银川商圈小微商户主',
    chipSub: '批发进货 + 直播备货 + 看样',
    persona: '银川兴庆商圈实体店门店经营与直播带货主理人',
    sceneMode: 'livestream_prep',
    prompt: '明天早上去批发市场进货，后天晚上八点直播带货，客户周六上午十点到店看样，还要安排盘点备货和写直播脚本，上午留专注时段。',
    deepWorkWindow: [540, 660],
    existingEvents: [
      {
        id: 'evt_mer_1',
        title: '门店早间收货与快递对单',
        dayIndex: 0,
        startMin: 690, // 11:30
        endMin: 750,   // 12:30
        location: '兴庆区门店',
        locationType: 'base',
        category: 'ops',
        isDeepWork: false,
        fixed: true
      },
      {
        id: 'evt_mer_2',
        title: '秋季新品专场直播带货',
        dayIndex: 2,
        startMin: 1200, // 20:00
        endMin: 1320,   // 22:00
        location: '兴庆区门店直播角',
        locationType: 'base',
        category: 'livestream',
        isDeepWork: false,
        fixed: true
      },
      {
        id: 'evt_mer_3',
        title: '重点批发客户到店看样洽谈',
        dayIndex: 5,
        startMin: 600, // 10:00
        endMin: 690,   // 11:30
        location: '兴庆区门店',
        locationType: 'base',
        category: 'client',
        isDeepWork: false,
        fixed: true
      }
    ],
    overdueSeedTask: {
      id: 'task_seed_mer',
      title: '直播间爆款商品价格牌与链接核对',
      dayIndex: 0,
      startMin: 900, // 15:00
      endMin: 960,   // 16:00
      durationMin: 60,
      location: '兴庆区门店',
      locationType: 'base',
      category: 'prep',
      isDeepWork: false,
      status: 'overdue',
      dueLabel: '今日 16:00 已临期未勾选',
      dependsOn: []
    }
  }
};

export const UNDERCONSTRAINED_DEMO_PROMPT = '帮我安排一下产品方案撰写和客户汇报材料';

export const DELAY_REASON_TAGS = [
  '客户微信临时改期',
  '跨城或同城通勤低估',
  '上午专注被消息打断',
  '前期备货步骤没拆细',
  '单任务耗时估得太紧',
  '考试或固定课表挤占'
];

export const VOUCHER_POLICY = {
  effectiveDate: '2026-11-30',
  discountRate: 0.20,
  policyName: '宁夏算力券新政（2026-11-30 施行，企业聚合采购 20% 抵扣口径）',
  note: '算力券仅抵扣推理算力费用，软件订阅费照常收取；当前展示内部账本测算值。'
};
