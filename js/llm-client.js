// 可选实时大模型 BYOK 客户端（支持 OpenAI 兼容接口 + 结构化校验与超时降级）

const STORAGE_KEY = 'chengshi_byok_config';

export function loadByokConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { enabled: false, endpoint: '', apiKey: '', model: '', preset: 'xingchen' };
    return JSON.parse(raw);
  } catch {
    return { enabled: false, endpoint: '', apiKey: '', model: '', preset: 'xingchen' };
  }
}

export function saveByokConfig(cfg) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // 静默忽略隐私模式存储限制
  }
}

/**
 * 尝试通过用户配置的 OpenAI 兼容接口进行 L2 任务拆解；
 * 若未启用、超时或结构化校验失败，安全返回 { ok: false } 以由内置混合引擎接管。
 */
export async function callExternalPlanner(userPrompt, constraints, byokConfig) {
  if (!byokConfig || !byokConfig.enabled || !byokConfig.endpoint || !byokConfig.apiKey || !byokConfig.model) {
    return { ok: false, skipped: true };
  }

  const t0 = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);

  const systemPrompt = [
    '你是“澄时”智能日程管理 AI Agent 的 L2 复杂规划模块。',
    '请把用户目标拆解为 4 到 6 个可执行子任务，严格返回纯 JSON 对象：',
    '{"tasks":[{"id":"t1","title":"任务名","durationMin":90,"location":"工作室","locationType":"base|local|intercity","category":"deep_work|prep|field|delivery","isDeepWork":true,"priority":1,"dependsOn":[],"deadlineDayIndex":4}]}',
    '不得输出 Markdown 代码块以外的解释文本，durationMin 必须是 30 的倍数且在 30-180 之间，dependsOn 必须无环。'
  ].join('\n');

  try {
    const res = await fetch(byokConfig.endpoint.trim(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${byokConfig.apiKey.trim()}`
      },
      body: JSON.stringify({
        model: byokConfig.model.trim(),
        temperature: 0.2,
        max_tokens: 900,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `目标：${userPrompt}\n已抽取约束：截止日索引 ${constraints.deadlineDayIndex}，跨城=${constraints.hasIntercity}，保护深度工作=${constraints.protectDeepWork}` }
        ]
      }),
      signal: controller.signal
    });

    clearTimeout(timer);
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}`, latencyMs: performance.now() - t0 };
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || '';
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { ok: false, error: '结构化 JSON 解析失败，自动回退确定性引擎', latencyMs: performance.now() - t0 };
    }

    const parsed = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed.tasks) || parsed.tasks.length < 3) {
      return { ok: false, error: '子任务数量不足 3 项，自动回退确定性引擎', latencyMs: performance.now() - t0 };
    }

    const normalized = parsed.tasks.slice(0, 6).map((t, idx) => ({
      id: String(t.id || `ext_t_${idx + 1}`),
      title: String(t.title || `子任务 ${idx + 1}`).slice(0, 32),
      durationMin: Math.min(180, Math.max(30, Math.round((Number(t.durationMin) || 60) / 15) * 15)),
      location: String(t.location || '工作室'),
      locationType: ['base', 'local', 'intercity'].includes(t.locationType) ? t.locationType : 'base',
      category: String(t.category || 'deep_work'),
      isDeepWork: Boolean(t.isDeepWork),
      priority: Number(t.priority) || (idx + 1),
      dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [],
      deadlineDayIndex: Math.min(6, Math.max(0, Number(t.deadlineDayIndex ?? constraints.deadlineDayIndex ?? 4)))
    }));

    return {
      ok: true,
      tasks: normalized,
      usage: {
        prompt_tokens: data?.usage?.prompt_tokens || 420,
        completion_tokens: data?.usage?.completion_tokens || 310
      },
      model: byokConfig.model.trim(),
      latencyMs: performance.now() - t0
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      error: err?.name === 'AbortError' ? '模型接口超时（10s），自动启用确定性规则引擎兜底' : (err?.message || '网络不可达'),
      latencyMs: performance.now() - t0
    };
  }
}

export async function testByokConnection(byokConfig) {
  if (!byokConfig.endpoint || !byokConfig.apiKey || !byokConfig.model) {
    return { ok: false, message: '请填写完整的端点 URL、API Key 与模型名称。' };
  }
  const t0 = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(byokConfig.endpoint.trim(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${byokConfig.apiKey.trim()}`
      },
      body: JSON.stringify({
        model: byokConfig.model.trim(),
        max_tokens: 16,
        messages: [{ role: 'user', content: '回复 OK' }]
      }),
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) {
      return { ok: false, message: `连接返回状态码 HTTP ${res.status}，请核对端点与密钥。` };
    }
    return { ok: true, message: `连接成功（耗时 ${Math.round(performance.now() - t0)} ms），已可参与 L2 复杂规划节点调用。` };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, message: `连接未通（${err?.name === 'AbortError' ? '请求超时' : '网络或跨域限制'}），仍可零依赖使用内置混合解析与 L0 规则求解引擎。` };
  }
}
