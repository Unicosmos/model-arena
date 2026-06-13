const fs = require('fs');
const path = require('path');

const HEALTH_FILE = path.join(__dirname, '.model-health.json');
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24小时

function loadHealth() {
  try {
    if (!fs.existsSync(HEALTH_FILE)) return {};
    return JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

function saveHealth(health) {
  try {
    fs.writeFileSync(HEALTH_FILE, JSON.stringify(health, null, 2));
  } catch (err) {
    console.error('保存健康状态失败:', err.message);
  }
}

async function probeModel(modelId, apiKey) {
  try {
    const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: modelId,
        stream: true,
        messages: [{ role: 'user', content: '1' }]
      })
    });
    // 如果返回 200 或 400（参数错误但模型存在），认为可用
    // 如果返回 401/403，说明模型不存在或无权限
    if (res.ok) return { ok: true, status: res.status };
    const data = await res.json().catch(() => ({}));
    const err = data.error?.message || '';
    if (err.includes('Access denied') || err.includes('does not exist') || err.includes('not found')) {
      return { ok: false, status: res.status, reason: err };
    }
    // 其他错误（如参数错误）认为模型存在但请求有问题
    return { ok: true, status: res.status, reason: err };
  } catch (err) {
    return { ok: false, status: 0, reason: err.message };
  }
}

async function runHealthCheck(apiKey, models) {
  const health = loadHealth();
  const now = Date.now();
  const needCheck = models.filter(m => {
    const h = health[m.id];
    return !h || (now - h.checkedAt > CACHE_TTL);
  });

  if (needCheck.length === 0) {
    console.log(`✅ 模型健康缓存有效，跳过探测`);
    return health;
  }

  console.log(`\n🔍 探测 ${needCheck.length} 个模型可用性...`);
  let checked = 0;
  for (const m of needCheck) {
    const result = await probeModel(m.id, apiKey);
    health[m.id] = {
      ok: result.ok,
      status: result.status,
      reason: result.reason,
      checkedAt: now
    };
    checked++;
    process.stdout.write(`\r  ${checked}/${needCheck.length} ${m.id} ${result.ok ? '✅' : '❌'}`);
  }
  process.stdout.write('\n');
  saveHealth(health);
  return health;
}

module.exports = { loadHealth, runHealthCheck };
