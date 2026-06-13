const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { loadHealth, runHealthCheck } = require('./model-health');

const PORT = 3000;

// ── .env fallback loader ──
if (!process.env.DASHSCOPE_API_KEY) {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        let val = trimmed.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
          val = val.slice(1, -1);
        process.env[trimmed.slice(0, eq).trim()] = val;
      }
    }
  }
}

const API_KEY = process.env.DASHSCOPE_API_KEY;
const API_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
const MULTIMODAL_GEN_URL = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

if (!API_KEY) {
  console.error('❌ 缺少 DASHSCOPE_API_KEY，请在 .env 文件中配置');
  process.exit(1);
}

// ── 加载模型注册表 ──
const MODELS_PATH = path.join(__dirname, 'models.json');
const MODEL_REGISTRY = JSON.parse(fs.readFileSync(MODELS_PATH, 'utf-8'));

// 展平模型列表，加快查找
const MODEL_MAP = {};
for (const group of MODEL_REGISTRY.groups) {
  for (const m of group.models) {
    m.vendor = group.vendor;
    m.vendorKey = group.vendorKey;
    MODEL_MAP[m.id] = m;
  }
}

const TEMP_DIR = path.join(os.tmpdir(), 'model-arena-images');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

// ── helpers ──
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function sseWrite(res, event, data) {
  const json = JSON.stringify(data);
  res.write(`event: ${event}\ndata: ${json}\n\n`);
}

// ── 收集某能力的模型（展平，含厂商信息，按厂商+层级排序） ──
const TIER_ORDER = { '旗舰': 0, '高端': 1, '旗舰生图': 1, '专业': 2, '专业生图': 2, '均衡': 3, '标准': 4, '标准生图': 4, '轻量': 5, '长文本': 6, '视觉': 7, '视觉旗舰': 7, '视觉标准': 8, '视觉新版': 9 };

function getModelsByCapability(capability) {
  const result = [];
  for (const group of MODEL_REGISTRY.groups) {
    for (const m of group.models) {
      if (m.capabilities && m.capabilities.includes(capability)) {
        result.push({
          id: m.id, name: m.name, tier: m.tier,
          vendor: group.vendor, vendorKey: group.vendorKey,
          pricePerMillion: m.pricePerMillion || null,
          pricePerImage: m.pricePerImage || null,
          capabilities: m.capabilities
        });
      }
    }
  }
  // 按厂商Key排序，同厂商内按层级排序
  result.sort((a, b) => {
    if (a.vendorKey !== b.vendorKey) return a.vendorKey.localeCompare(b.vendorKey);
    return (TIER_ORDER[a.tier] ?? 99) - (TIER_ORDER[b.tier] ?? 99);
  });
  return result;
}

// 默认选中的模型（每个厂商取第一个合适的）
function getDefaultSelected(capability) {
  const byVendor = {};
  for (const group of MODEL_REGISTRY.groups) {
    const first = group.models.find(m => m.capabilities && m.capabilities.includes(capability));
    if (first) byVendor[group.vendorKey] = first.id;
  }
  return Object.values(byVendor);
}

// ── server ──
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }

  // 静态页面
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf-8'));
    return;
  }

  // ── GET /api/models ── (含厂商颜色、备注、健康状态)
  if (req.method === 'GET' && req.url === '/api/models') {
    const health = loadHealth();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      note: MODEL_REGISTRY.note,
      pricingUrl: MODEL_REGISTRY.pricingUrl,
      groups: MODEL_REGISTRY.groups.map(g => ({
        vendor: g.vendor, vendorKey: g.vendorKey,
        color: g.color, note: g.note,
        models: g.models.map(m => ({
          id: m.id, name: m.name, tier: m.tier,
          capabilities: m.capabilities,
          pricePerMillion: m.pricePerMillion || null,
          pricePerImage: m.pricePerImage || null,
          health: health[m.id] || null
        }))
      }))
    }));
    return;
  }

  // ════════════════════════════════════════════════════════
  //  POST /api/compare/stream  — SSE 流式对比
  // ════════════════════════════════════════════════════════
  if (req.method === 'POST' && req.url === '/api/compare/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });

    try {
      const parsed = JSON.parse(await readBody(req));
      const { imageBase64, mimeType, prompt } = parsed;

      // 支持传入选中的模型列表
      let targetModels = parsed.models || [];
      const capability = imageBase64 ? 'vision' : 'text';
      if (!targetModels.length) targetModels = getDefaultSelected(capability);

      const modelsToCompare = targetModels
        .map(id => MODEL_MAP[id])
        .filter(m => m && m.capabilities && m.capabilities.includes(capability));

      if (!modelsToCompare.length) {
        sseWrite(res, 'fatal', { error: '没有可用的模型用于对比' });
        res.end(); return;
      }

      const startTime = Date.now();
      sseWrite(res, 'models', modelsToCompare.map(m => ({
        id: m.id, name: m.name, tier: m.tier,
        vendor: m.vendor, vendorKey: m.vendorKey,
        pricePerMillion: m.pricePerMillion || null
      })));

      const modelStates = {};
      modelsToCompare.forEach(m => { modelStates[m.id] = { content: '', usage: null, error: null, firstTokenTime: null }; });

      const tasks = modelsToCompare.map(async (model) => {
        const modelStart = Date.now();
        try {
          const messages = imageBase64
            ? [{ role: 'user', content: [
                { type: 'image_url', image_url: { url: `data:${mimeType || 'image/png'};base64,${imageBase64}` } },
                { type: 'text', text: prompt || '描述这张图片' }
              ]}]
            : [{ role: 'user', content: prompt || '你好' }];

          const apiRes = await fetch(API_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
            body: JSON.stringify({ model: model.id, stream: true, stream_options: { include_usage: true }, messages })
          });

          if (!apiRes.ok || !apiRes.body) {
            let errMsg = `HTTP ${apiRes.status}`;
            try { const err = await apiRes.json(); errMsg = err.error?.message || errMsg; } catch {}
            throw new Error(errMsg);
          }

          const reader = apiRes.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();

            for (const line of lines) {
              if (!line.startsWith('data: ')) continue;
              const data = line.slice(6);
              if (data.trim() === '[DONE]') continue;
              try {
                const p = JSON.parse(data);
                const delta = p.choices?.[0]?.delta?.content;
                if (delta) {
                  if (!modelStates[model.id].firstTokenTime) {
                    modelStates[model.id].firstTokenTime = Date.now() - modelStart;
                    sseWrite(res, 'first-token', { model: model.id, elapsed: modelStates[model.id].firstTokenTime });
                  }
                  modelStates[model.id].content += delta;
                  sseWrite(res, 'delta', { model: model.id, content: delta });
                }
                if (p.usage) modelStates[model.id].usage = p.usage;
              } catch {}
            }
          }

          const elapsed = Date.now() - modelStart;
          sseWrite(res, 'done', {
            model: model.id, usage: modelStates[model.id].usage, elapsed,
            firstTokenTime: modelStates[model.id].firstTokenTime,
            pricePerMillion: model.pricePerMillion || null
          });
        } catch (err) {
          let errorType = 'unknown';
          const msg = err.message.toLowerCase();
          if (msg.includes('access denied') || msg.includes('access_denied')) errorType = 'access_denied';
          else if (msg.includes('not found') || msg.includes('does not exist')) errorType = 'model_not_found';
          else if (msg.includes('rate limit') || msg.includes('too many requests')) errorType = 'rate_limit';
          else if (msg.includes('invalid parameter') || msg.includes('illegal')) errorType = 'invalid_param';
          sseWrite(res, 'error', { model: model.id, error: err.message, errorType, elapsed: Date.now() - modelStart });
        }
      });

      await Promise.all(tasks);
      sseWrite(res, 'summary', { totalElapsed: Date.now() - startTime });
    } catch (err) {
      sseWrite(res, 'fatal', { error: err.message });
    }
    res.end();
    return;
  }

  // ════════════════════════════════════════════════════════
  //  POST /api/generate  — 文生图（多模态生成）
  // ════════════════════════════════════════════════════════
  if (req.method === 'POST' && req.url === '/api/generate') {
    try {
      const parsed = JSON.parse(await readBody(req));
      const { prompt, size } = parsed;

      let targetModels = parsed.models || [];
      if (!targetModels.length) targetModels = getDefaultSelected('image-gen');

      const imageModels = targetModels
        .map(id => MODEL_MAP[id])
        .filter(m => m && m.capabilities && m.capabilities.includes('image-gen'));

      const results = await Promise.all(imageModels.map(async (model) => {
        const start = Date.now();
        try {
          const response = await fetch(MULTIMODAL_GEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
            body: JSON.stringify({
              model: model.id,
              input: {
                messages: [
                  {
                    role: 'user',
                    content: [
                      { text: prompt }
                    ]
                  }
                ]
              },
              parameters: {
                prompt_extend: true,
                watermark: false,
                size: size || '2048*2048'
              }
            })
          });
          const data = await response.json();
          const elapsed = Date.now() - start;

          if (data.code) {
            return { model: model.id, name: model.name, desc: model.tier, vendor: model.vendor, error: data.message || data.code, elapsed, pricePerImage: model.pricePerImage };
          }

          const imgUrl = data.output?.choices?.[0]?.message?.content?.[0]?.image;
          if (!imgUrl) {
            return { model: model.id, name: model.name, desc: model.tier, vendor: model.vendor, error: '未返回图片', elapsed, pricePerImage: model.pricePerImage };
          }

          const imgRes = await fetch(imgUrl);
          const imgBuffer = Buffer.from(await imgRes.arrayBuffer());
          return { model: model.id, name: model.name, desc: model.tier, vendor: model.vendor, image: `data:image/png;base64,${imgBuffer.toString('base64')}`, elapsed, pricePerImage: model.pricePerImage };
        } catch (err) {
          return { model: model.id, name: model.name, desc: model.tier, vendor: model.vendor, error: err.message, elapsed: Date.now() - start, pricePerImage: model.pricePerImage };
        }
      }));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, async () => {
  const vision = getModelsByCapability('vision');
  const text = getModelsByCapability('text');
  const img = getModelsByCapability('image-gen');
  console.log(`\n🎯 模型竞技场已启动 — http://localhost:${PORT}`);
  console.log(`\n注册模型：${MODEL_REGISTRY.groups.length} 个厂商`);
  console.log(`  文本: ${text.length} 个 | 视觉: ${vision.length} 个 | 生图: ${img.length} 个`);
  console.log(`价格说明：所有价格为参考值，详见官方定价页`);
  // 异步探测模型可用性
  const allModels = [...text, ...vision, ...img];
  const uniqueModels = [];
  const seen = new Set();
  for (const m of allModels) { if (!seen.has(m.id)) { seen.add(m.id); uniqueModels.push(m); } }
  await runHealthCheck(API_KEY, uniqueModels).catch(() => {});
});