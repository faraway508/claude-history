// ================================================================
//  TaskFlow Server — 自动读取 Claude Code 历史任务
//  启动: node server.js
//  访问: http://localhost:3344
// ================================================================

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { spawn, exec } = require('child_process');

const HOME = process.env.USERPROFILE || process.env.HOME;
const CC_DIR = path.join(HOME, '.claude/projects/C--Users-CDL');
const HISTORY_FILE = path.join(HOME, '.claude/history.jsonl');
const DATA_FILE = path.join(__dirname, 'data.json');
const WORKSPACE_DIR = path.join(__dirname, 'workspaces');
const PORT = 3344;

// 确保工作台目录存在
if (!fs.existsSync(WORKSPACE_DIR)) fs.mkdirSync(WORKSPACE_DIR, { recursive: true });

// 递增的工作台 ID
let workspaceCounter = Date.now();

// ── 内存数据 ──
let data = {
  autoTasks: [],   // 从 Claude Code 自动导入的任务
  manualTasks: [], // 用户手动创建的任务
  tags: ['前端', '后端', '运维', '数据库', '测试', '部署', 'CLI', '代码审查', '配置'],
  lastSync: null,
};

// ── 加载持久化数据 ──
function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      const saved = JSON.parse(raw);
      data.manualTasks = saved.manualTasks || [];
      data.tags = saved.tags || data.tags;
    }
  } catch (e) { console.error('加载数据失败:', e.message); }
}

function saveData() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify({
      manualTasks: data.manualTasks,
      tags: data.tags,
      lastSync: data.lastSync,
    }, null, 2), 'utf-8');
  } catch (e) { console.error('保存数据失败:', e.message); }
}

// ── 解析 Claude Code 会话文件 ──
function scanClaudeSessions() {
  const tasks = [];
  if (!fs.existsSync(CC_DIR)) return tasks;

  const files = fs.readdirSync(CC_DIR)
    .filter(f => f.endsWith('.jsonl') && f.length > 36)
    .sort((a, b) => b.localeCompare(a));

  const seen = new Set();

  for (const file of files) {
    const fp = path.join(CC_DIR, file);
    try {
      const content = fs.readFileSync(fp, 'utf-8');
      const lines = content.split('\n').filter(Boolean);
      const session = { id: '', title: '', messages: [], firstPrompt: '', timestamp: '' };

      for (const line of lines) {
        try {
          const entry = JSON.parse(line);

          if (entry.sessionId) session.id = entry.sessionId;
          if (entry.type === 'ai-title' && entry.aiTitle && !session.title) {
            session.title = entry.aiTitle;
          }
          if (entry.type === 'last-prompt' && entry.lastPrompt && !session.firstPrompt) {
            session.firstPrompt = entry.lastPrompt;
          }
          if (entry.timestamp && !session.timestamp) session.timestamp = entry.timestamp;

          // 提取用户消息
          if (entry.type === 'user' && entry.message) {
            let text = '';
            const c = entry.message.content;
            if (typeof c === 'string') text = c;
            else if (Array.isArray(c)) text = c.map(x => typeof x === 'string' ? x : x.text || '').join(' ');

            if (text.trim()) {
              session.messages.push({ role: 'user', text: text.trim(), ts: entry.timestamp });
            }
          }

          // 提取 assistant 回复
          if (entry.message && entry.message.role === 'assistant') {
            const content = entry.message.content || [];
            let text = '';
            let tools = [];
            for (const part of content) {
              if (part.type === 'text') text += part.text;
              if (part.type === 'tool_use') tools.push(part.name);
            }
            if (text.trim() || tools.length > 0) {
              session.messages.push({
                role: 'assistant',
                text: text.trim().substring(0, 300),
                tools,
                ts: entry.timestamp,
              });
            }
          }
        } catch (e) { /* skip bad lines */ }
      }

      if (!session.title && session.firstPrompt) {
        session.title = session.firstPrompt.substring(0, 60);
      }
      if (!session.title && session.messages.length > 0) {
        const first = session.messages.find(m => m.role === 'user');
        if (first) session.title = first.text.substring(0, 60);
      }
      if (!session.title) session.title = '未命名会话';
      if (!session.id) continue;

      // 去重：每个 session 只取一次
      const key = session.id + '|' + session.title;
      if (seen.has(key)) continue;
      seen.add(key);

      const ts = session.timestamp || (session.messages[0] && session.messages[0].ts) || new Date().toISOString();
      const msgCount = session.messages.filter(m => m.role === 'user').length;

      tasks.push({
        id: 'cc_' + session.id,
        title: session.title,
        command: session.firstPrompt || (session.messages.find(m => m.role === 'user') || {}).text || '',
        description: `Claude Code 会话 · ${msgCount} 轮对话`,
        timestamp: ts,
        status: 'success',
        tags: ['CLI'],
        notes: '',
        favorite: false,
        source: 'claude-code',
        execCount: msgCount,
        messages: session.messages.slice(0, 20),
      });
    } catch (e) { /* skip bad files */ }
  }

  return tasks;
}

// ── 同步 Claude Code 历史 ──
function syncClaudeHistory() {
  console.log('  ↻ 扫描 Claude Code 历史记录...');
  const scanned = scanClaudeSessions();
  const existingIds = new Set(data.autoTasks.map(t => t.id));

  let added = 0;
  for (const task of scanned) {
    if (!existingIds.has(task.id)) {
      data.autoTasks.push(task);
      added++;
    }
  }

  // 按时间降序
  data.autoTasks.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  data.lastSync = new Date().toISOString();

  if (added > 0) console.log(`  ✓ 新增 ${added} 条历史记录`);
  else console.log(`  - 无新记录`);
  return added;
}

// ── 获取每日日志 ──
function getDailyLog(dateStr) {
  // dateStr: '2026-06-15' 或 'today'/'yesterday'
  let target;
  if (dateStr === 'today') target = new Date();
  else if (dateStr === 'yesterday') { target = new Date(); target.setDate(target.getDate() - 1); }
  else target = new Date(dateStr);

  const y = target.getFullYear();
  const m = String(target.getMonth() + 1).padStart(2, '0');
  const d = String(target.getDate()).padStart(2, '0');
  const dateKey = `${y}-${m}-${d}`;

  const allTasks = [...data.autoTasks, ...data.manualTasks];

  const dayTasks = allTasks.filter(t => {
    if (!t.timestamp) return false;
    const td = new Date(t.timestamp);
    return td.getFullYear() === y && td.getMonth() === target.getMonth() && td.getDate() === target.getDate();
  });

  // 按时间排序
  dayTasks.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  return {
    date: dateKey,
    total: dayTasks.length,
    tasks: dayTasks,
    autoCount: dayTasks.filter(t => t.source === 'claude-code').length,
    manualCount: dayTasks.filter(t => t.source !== 'claude-code').length,
  };
}

// ── 获取日期范围日志 ──
function getLogRange(days) {
  const result = [];
  for (let i = 0; i < days; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const key = `${y}-${m}-${day}`;
    const log = getDailyLog(key);
    if (log.total > 0) result.push(log);
  }
  return result;
}

// ── HTTP 服务 ──
const server = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);
  const p = parsed.pathname;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // API: 获取所有任务
  if (p === '/api/tasks') {
    const source = parsed.query.source || 'all';
    let list = [];
    if (source === 'auto') list = data.autoTasks;
    else if (source === 'manual') list = data.manualTasks;
    else list = [...data.autoTasks, ...data.manualTasks];

    list.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(list));
    return;
  }

  // API: 获取每日日志
  if (p === '/api/daily') {
    const date = parsed.query.date || 'today';
    const log = getDailyLog(date);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(log));
    return;
  }

  // API: 获取日志范围（最近 N 天）
  if (p === '/api/logs') {
    const days = parseInt(parsed.query.days) || 7;
    const logs = getLogRange(days);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(logs));
    return;
  }

  // API: 手动创建任务
  if (p === '/api/tasks/create' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const t = JSON.parse(body);
        const task = {
          id: 'manual_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          title: t.title || '未命名',
          command: t.command || '',
          description: t.description || '',
          timestamp: new Date().toISOString(),
          status: t.status || 'pending',
          tags: t.tags || [],
          notes: t.notes || '',
          favorite: false,
          source: 'manual',
          execCount: 0,
        };
        data.manualTasks.unshift(task);
        saveData();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(task));
      } catch (e) {
        res.writeHead(400); res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // API: 更新任务
  if (p.startsWith('/api/tasks/update/') && req.method === 'POST') {
    const id = p.replace('/api/tasks/update/', '');
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const updates = JSON.parse(body);
        const task = data.manualTasks.find(t => t.id === id);
        if (!task) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
        Object.assign(task, updates);
        saveData();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(task));
      } catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  // API: 删除任务
  if (p.startsWith('/api/tasks/delete/') && req.method === 'POST') {
    const id = p.replace('/api/tasks/delete/', '');
    const idx = data.manualTasks.findIndex(t => t.id === id);
    if (idx === -1) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
    data.manualTasks.splice(idx, 1);
    saveData();
    res.writeHead(200); res.end(JSON.stringify({ ok: true }));
    return;
  }

  // API: 获取统计
  if (p === '/api/stats') {
    const all = [...data.autoTasks, ...data.manualTasks];
    const today = new Date(); today.setHours(0,0,0,0);
    const weekAgo = new Date(); weekAgo.setDate(weekAgo.getDate() - 7);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      total: all.length,
      auto: data.autoTasks.length,
      manual: data.manualTasks.length,
      today: all.filter(t => new Date(t.timestamp) >= today).length,
      thisWeek: all.filter(t => new Date(t.timestamp) >= weekAgo).length,
      tags: data.tags,
      lastSync: data.lastSync,
    }));
    return;
  }

  // API: 强制同步
  if (p === '/api/sync') {
    const added = syncClaudeHistory();
    saveData();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ added, total: data.autoTasks.length, lastSync: data.lastSync }));
    return;
  }

  // API: 导出
  if (p === '/api/export') {
    const exportData = {
      autoTasks: data.autoTasks,
      manualTasks: data.manualTasks,
      tags: data.tags,
      exportedAt: new Date().toISOString(),
    };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(exportData, null, 2));
    return;
  }

  // API: 导入
  if (p === '/api/import' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const importData = JSON.parse(body);
        if (importData.autoTasks) {
          const existing = new Set(data.autoTasks.map(t => t.id));
          for (const t of importData.autoTasks) {
            if (!existing.has(t.id)) { data.autoTasks.push(t); existing.add(t.id); }
          }
        }
        if (importData.manualTasks) {
          const existing = new Set(data.manualTasks.map(t => t.id));
          for (const t of importData.manualTasks) {
            if (!existing.has(t.id)) { data.manualTasks.push(t); existing.add(t.id); }
          }
        }
        if (importData.tags) {
          for (const tag of importData.tags) {
            if (!data.tags.includes(tag)) data.tags.push(tag);
          }
        }
        saveData();
        res.writeHead(200); res.end(JSON.stringify({ ok: true }));
      } catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  // ── API: 打开工作台（新 Claude Code 终端） ──
  if (p === '/api/workspace') {
    const title = parsed.query.title || 'TaskFlow 工作台';
    const prompt = parsed.query.prompt || '';
    const cwd = parsed.query.cwd || HOME;

    const wsId = (workspaceCounter++).toString(36);
    const safeTitle = title.replace(/[<>"'&|]/g, '_').substring(0, 60);

    // 创建上下文摘要文件，方便新 Claude Code 了解背景
    const ctxFile = path.join(WORKSPACE_DIR, `ws_${wsId}.md`);
    const ctxContent = `# ${title}\n\n> 从 TaskFlow 历史任务打开\n> ${new Date().toLocaleString('zh-CN')}\n\n## 任务描述\n\n${title}\n\n## 初始命令\n\n\`\`\`\n${prompt || '(无)'}\n\`\`\`\n\n---\n*此文件由 TaskFlow 自动生成，可删除*\n`;
    fs.writeFileSync(ctxFile, ctxContent, 'utf-8');

    // 启动新的 Claude Code 终端
    try {
      // Windows Terminal 优先
      const wtPath = path.join(process.env.LOCALAPPDATA || HOME, 'Microsoft', 'WindowsApps', 'wt.exe');
      const hasWT = fs.existsSync(wtPath);

      if (hasWT) {
        // 使用 Windows Terminal 打开新标签页
        const args = [
          '--window', '0',
          '--title', safeTitle,
          '-d', cwd,
          'cmd', '/k', `cd /d "${cwd}" && echo. && echo === TaskFlow: ${safeTitle} === && echo. && claude`
        ];
        spawn(wtPath, args, { detached: true, stdio: 'ignore' }).unref();
      } else {
        // 降级到 cmd
        const cmd = `cd /d "${cwd}" && echo. && echo === ${safeTitle} === && echo. && claude`;
        spawn('cmd', ['/c', 'start', safeTitle, 'cmd', '/k', cmd], {
          detached: true, stdio: 'ignore', shell: true,
        }).unref();
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        workspaceId: wsId,
        title: safeTitle,
        contextFile: ctxFile,
        message: '已打开新的 Claude Code 工作台',
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // API: 获取工作台列表（扫描运行的 claude 进程）
  if (p === '/api/workspaces') {
    try {
      exec('tasklist /FI "IMAGENAME eq claude.exe" /FO CSV /NH', (err, stdout) => {
        let count = 0;
        if (!err && stdout) {
          count = stdout.trim().split('\n').filter(l => l.trim()).length;
        }
        // 扫描工作台目录的上下文文件
        let wsFiles = [];
        try {
          wsFiles = fs.readdirSync(WORKSPACE_DIR)
            .filter(f => f.endsWith('.md'))
            .map(f => {
              const stat = fs.statSync(path.join(WORKSPACE_DIR, f));
              return { file: f, created: stat.birthtime || stat.mtime };
            })
            .sort((a, b) => new Date(b.created) - new Date(a.created));
        } catch(e) {}

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ running: count, history: wsFiles }));
      });
    } catch (e) {
      res.writeHead(500); res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── 静态文件 ──
  if (p === '/' || p === '/index.html') {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf-8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  res.writeHead(404); res.end('Not Found');
});

// ── 定时同步（每 5 分钟） ──
function startSyncTimer() {
  // 首次启动立即同步
  const added = syncClaudeHistory();
  saveData();
  console.log(`  ✓ 初始同步完成，共 ${data.autoTasks.length} 条 Claude Code 历史记录`);

  // 每 5 分钟检查新记录
  setInterval(() => {
    const added = syncClaudeHistory();
    if (added > 0) saveData();
  }, 5 * 60 * 1000);
}

// ── 启动 ──
loadData();
server.listen(PORT, () => {
  console.log(`\n  ✦ TaskFlow Server ✦`);
  console.log(`  🌐 http://localhost:${PORT}`);
  console.log(`  📁 监控: ${CC_DIR}`);
  console.log(`  💾 数据: ${DATA_FILE}\n`);
  startSyncTimer();
});
