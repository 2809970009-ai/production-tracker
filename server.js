const express = require('express');
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const QRCode = require('qrcode');
const path = require('path');
const crypto = require('crypto');
const { Document, Packer, Paragraph, Table, TableRow, TableCell, TextRun, ImageRun, AlignmentType, WidthType, PageBreak } = require('docx');

const app = express();
const PORT = process.env.PORT || 3000;
// 持久化JWT密钥：优先使用环境变量，否则使用固定默认值（云端重启不会让所有人掉线）
const JWT_SECRET = process.env.JWT_SECRET || '27b19e4cb60363a978b68327613dafb5071cacd425f3e452fd4ff0df64210ea4';

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Database setup
const db = new Database(path.join(__dirname, 'data.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Create tables with customer_name column
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT,
    role TEXT DEFAULT 'worker',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS processes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    order_index INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contract_no TEXT NOT NULL,
    customer_name TEXT DEFAULT '',
    project_name TEXT NOT NULL,
    cabinet_type TEXT NOT NULL,
    cabinet_no TEXT NOT NULL,
    task_order_no TEXT NOT NULL,
    sn_no TEXT UNIQUE NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS work_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL,
    process_id INTEGER NOT NULL,
    worker_name TEXT NOT NULL,
    completed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (item_id) REFERENCES items(id),
    FOREIGN KEY (process_id) REFERENCES processes(id),
    UNIQUE(item_id, process_id)
  );
`);

// Add customer_name column if upgrading from old schema
try {
  db.exec("ALTER TABLE items ADD COLUMN customer_name TEXT DEFAULT ''");
} catch(e) { /* column already exists */ }

// Insert default processes
const processCount = db.prepare('SELECT COUNT(*) as cnt FROM processes').get();
if (processCount.cnt === 0) {
  const insert = db.prepare('INSERT INTO processes (name, order_index) VALUES (?, ?)');
  insert.run('半成品', 1);
  insert.run('原材料', 2);
  insert.run('标签标识', 3);
  insert.run('接线', 4);
}

// ============ Auth ============

// Admin only - simple token auth for worker name identification
function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: '未登录' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (e) {
    res.status(401).json({ error: '登录已过期' });
  }
}

function adminMiddleware(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: '无权限' });
  next();
}

// ============ Auth Routes (admin only) ============

// Login (admin only)
app.post('/api/login', (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: '请输入账号和密码' });
    }
    const passwordHash = crypto.createHash('sha256').update(password).digest('hex');
    const user = db.prepare('SELECT * FROM users WHERE username = ? AND password_hash = ? AND role = ?').get(username, passwordHash, 'admin');
    if (!user) {
      return res.status(401).json({ error: '账号或密码错误' });
    }
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '24h' });
    res.json({ token, username: user.username, role: user.role });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/user', authMiddleware, (req, res) => {
  const user = db.prepare('SELECT id, username, role, created_at FROM users WHERE id = ?').get(req.user.id);
  res.json(user);
});

// ============ Worker name check-in (no auth needed) ============
app.post('/api/worker/checkin', (req, res) => {
  const { name } = req.body;
  if (!name || name.trim().length === 0) {
    return res.status(400).json({ error: '请输入姓名' });
  }
  const workerName = name.trim();
  const token = jwt.sign({ workerName, role: 'worker' }, JWT_SECRET, { expiresIn: '24h' });
  res.json({ token, workerName });
});

// ============ Item Routes ============

// Get all items (admin)
app.get('/api/items', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const { search, page = 1, limit = 50 } = req.query;
    let query = 'SELECT * FROM items';
    let params = [];
    if (search) {
      query += ' WHERE contract_no LIKE ? OR customer_name LIKE ? OR project_name LIKE ? OR cabinet_type LIKE ? OR cabinet_no LIKE ? OR task_order_no LIKE ? OR sn_no LIKE ?';
      const s = `%${search}%`;
      params = [s, s, s, s, s, s, s];
    }
    query += ' ORDER BY id DESC LIMIT ? OFFSET ?';
    params.push(Number(limit), (Number(page) - 1) * Number(limit));

    const items = db.prepare(query).all(...params);
    const countQuery = search
      ? 'SELECT COUNT(*) as total FROM items WHERE contract_no LIKE ? OR customer_name LIKE ? OR project_name LIKE ? OR cabinet_type LIKE ? OR cabinet_no LIKE ? OR task_order_no LIKE ? OR sn_no LIKE ?'
      : 'SELECT COUNT(*) as total FROM items';
    const countParams = search ? [`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`] : [];
    const total = db.prepare(countQuery).get(...countParams).total;

    res.json({ items, total, page: Number(page), limit: Number(limit) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get item by SN (worker needs auth from checkin)
app.get('/api/items/sn/:sn', authMiddleware, (req, res) => {
  try {
    const item = db.prepare('SELECT * FROM items WHERE sn_no = ?').get(req.params.sn);
    if (!item) return res.status(404).json({ error: '未找到该SN号' });

    const records = db.prepare(`
      SELECT wr.*, p.name as process_name, wr.worker_name
      FROM work_records wr
      JOIN processes p ON wr.process_id = p.id
      WHERE wr.item_id = ?
    `).all(item.id);

    const processes = db.prepare('SELECT * FROM processes ORDER BY order_index').all();
    const processStatus = processes.map(p => {
      const record = records.find(r => r.process_id === p.id);
      return {
        ...p,
        completed: !!record,
        completed_by: record ? record.worker_name : null,
        completed_at: record ? record.completed_at : null
      };
    });

    res.json({ item, processes: processStatus, records });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Add single item (admin)
app.post('/api/items', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const { contract_no, customer_name, project_name, cabinet_type, cabinet_no, task_order_no, sn_no } = req.body;
    if (!contract_no || !project_name || !cabinet_no || !task_order_no || !cabinet_type || !sn_no) {
      return res.status(400).json({ error: '必填字段不能为空' });
    }
    const existing = db.prepare('SELECT id FROM items WHERE sn_no = ?').get(sn_no);
    if (existing) return res.status(400).json({ error: 'SN号已存在' });

    const result = db.prepare(
      'INSERT INTO items (contract_no, customer_name, project_name, cabinet_type, cabinet_no, task_order_no, sn_no) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(contract_no, customer_name || '', project_name, cabinet_type, cabinet_no, task_order_no, sn_no);

    res.json({ id: result.lastInsertRowid, message: '添加成功' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Batch add items (admin)
app.post('/api/items/batch', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const { items } = req.body;
    if (!items || !items.length) return res.status(400).json({ error: '请提供数据' });

    const insert = db.prepare(
      'INSERT OR IGNORE INTO items (contract_no, customer_name, project_name, cabinet_type, cabinet_no, task_order_no, sn_no) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );

    let added = 0, skipped = 0;
    const addedItems = [];
    const insertMany = db.transaction((rows) => {
      for (const row of rows) {
        const r = insert.run(
          row.contract_no, row.customer_name || '', row.project_name,
          row.cabinet_type, row.cabinet_no, row.task_order_no, row.sn_no
        );
        if (r.changes > 0) { added++; addedItems.push(row); }
        else skipped++;
      }
    });

    insertMany(items);
    res.json({ added, skipped, addedItems, message: `成功导入 ${added} 条，跳过 ${skipped} 条（SN重复）` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Delete item (admin)
app.delete('/api/items/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    db.prepare('DELETE FROM work_records WHERE item_id = ?').run(req.params.id);
    db.prepare('DELETE FROM items WHERE id = ?').run(req.params.id);
    res.json({ message: '删除成功' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============ Work Records (worker) ============

app.get('/api/processes', authMiddleware, (req, res) => {
  const processes = db.prepare('SELECT * FROM processes ORDER BY order_index').all();
  res.json(processes);
});

// Complete a process
app.post('/api/work-records', authMiddleware, (req, res) => {
  try {
    const { sn_no, process_id } = req.body;
    const workerName = req.user.workerName || req.user.username;

    if (!workerName) return res.status(400).json({ error: '请先输入姓名' });

    const item = db.prepare('SELECT * FROM items WHERE sn_no = ?').get(sn_no);
    if (!item) return res.status(404).json({ error: '未找到该SN号对应的数据' });

    const existing = db.prepare('SELECT * FROM work_records WHERE item_id = ? AND process_id = ?').get(item.id, process_id);
    if (existing) {
      const processName = db.prepare('SELECT name FROM processes WHERE id = ?').get(process_id);
      return res.status(400).json({
        error: `工序「${processName.name}」已被 ${existing.worker_name} 完成，不能重复选择`,
        completed_by: existing.worker_name
      });
    }

    db.prepare('INSERT INTO work_records (item_id, process_id, worker_name) VALUES (?, ?, ?)').run(item.id, process_id, workerName);

    const processName = db.prepare('SELECT name FROM processes WHERE id = ?').get(process_id);
    res.json({ message: `工序「${processName.name}」确认完成`, item_id: item.id, process_id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============ Admin Routes ============

app.get('/api/admin/overview', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const totalItems = db.prepare('SELECT COUNT(*) as cnt FROM items').get().cnt;
    const totalProcesses = totalItems * 4;
    const completed = db.prepare('SELECT COUNT(*) as cnt FROM work_records').get().cnt;

    const processStats = db.prepare(`
      SELECT p.id, p.name, COUNT(wr.id) as completed_count
      FROM processes p
      LEFT JOIN work_records wr ON p.id = wr.process_id
      GROUP BY p.id
      ORDER BY p.order_index
    `).all();

    const workerCount = db.prepare("SELECT COUNT(DISTINCT worker_name) as cnt FROM work_records").get().cnt;
    const todayRecords = db.prepare("SELECT COUNT(*) as cnt FROM work_records WHERE date(completed_at) = date('now', 'localtime')").get().cnt;

    res.json({ totalItems, totalProcesses, completed, processStats, workerCount, todayRecords });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Detailed cabinet overview with processes
app.get('/api/admin/cabinet-detail', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const items = db.prepare('SELECT * FROM items ORDER BY id DESC').all();
    const processes = db.prepare('SELECT * FROM processes ORDER BY order_index').all();

    const result = items.map(item => {
      const completedProcesses = db.prepare(`
        SELECT wr.process_id, p.name, wr.worker_name, wr.completed_at
        FROM work_records wr
        JOIN processes p ON wr.process_id = p.id
        WHERE wr.item_id = ?
        ORDER BY p.order_index
      `).all(item.id);

      const processMap = {};
      completedProcesses.forEach(p => { processMap[p.process_id] = p; });

      const processStatus = processes.map(p => ({
        ...p,
        completed: !!processMap[p.id],
        completed_by: processMap[p.id] ? processMap[p.id].worker_name : null,
        completed_at: processMap[p.id] ? processMap[p.id].completed_at : null
      }));

      return {
        ...item,
        processStatus,
        allDone: completedProcesses.length === 4,
        completedCount: completedProcesses.length
      };
    });

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// All process records combined
app.get('/api/admin/all-processes', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const { sort, order, search, page = 1, limit = 50 } = req.query;
    let whereClause = '';
    let params = [];

    if (search) {
      whereClause = 'WHERE i.contract_no LIKE ? OR i.customer_name LIKE ? OR i.project_name LIKE ? OR i.cabinet_type LIKE ? OR i.cabinet_no LIKE ? OR i.task_order_no LIKE ? OR i.sn_no LIKE ? OR wr.worker_name LIKE ? OR p.name LIKE ?';
      const s = `%${search}%`;
      params = [s, s, s, s, s, s, s, s, s];
    }

    let orderClause = 'ORDER BY wr.completed_at DESC';
    if (sort === 'completed_at') orderClause = `ORDER BY wr.completed_at ${order === 'asc' ? 'ASC' : 'DESC'}`;
    else if (sort === 'sn_no') orderClause = `ORDER BY i.sn_no ${order === 'asc' ? 'ASC' : 'DESC'}`;

    const records = db.prepare(`
      SELECT wr.*, p.name as process_name,
        i.contract_no, i.customer_name, i.project_name, i.cabinet_type, i.cabinet_no, i.task_order_no, i.sn_no
      FROM work_records wr
      JOIN items i ON wr.item_id = i.id
      JOIN processes p ON wr.process_id = p.id
      ${whereClause}
      ${orderClause}
      LIMIT ? OFFSET ?
    `).all(...params, Number(limit), (Number(page) - 1) * Number(limit));

    const countRow = db.prepare(`
      SELECT COUNT(*) as total FROM work_records wr
      JOIN items i ON wr.item_id = i.id
      JOIN processes p ON wr.process_id = p.id
      ${whereClause}
    `).get(...params);

    res.json({ records, total: countRow.total, page: Number(page), limit: Number(limit) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Process detail
app.get('/api/admin/process-detail/:processId', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const { processId } = req.params;
    const { search, page = 1, limit = 50 } = req.query;

    const processName = db.prepare('SELECT name FROM processes WHERE id = ?').get(processId);
    if (!processName) return res.status(404).json({ error: '工序不存在' });

    let whereClause = 'WHERE wr.process_id = ?';
    let params = [processId];

    if (search) {
      whereClause += ' AND (i.contract_no LIKE ? OR i.customer_name LIKE ? OR i.project_name LIKE ? OR i.cabinet_type LIKE ? OR i.cabinet_no LIKE ? OR i.task_order_no LIKE ? OR i.sn_no LIKE ? OR wr.worker_name LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s, s, s, s, s, s);
    }

    const records = db.prepare(`
      SELECT wr.*,
        i.contract_no, i.customer_name, i.project_name, i.cabinet_type, i.cabinet_no, i.task_order_no, i.sn_no
      FROM work_records wr
      JOIN items i ON wr.item_id = i.id
      ${whereClause}
      ORDER BY wr.completed_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, Number(limit), (Number(page) - 1) * Number(limit));

    const countRow = db.prepare(`
      SELECT COUNT(*) as total FROM work_records wr
      JOIN items i ON wr.item_id = i.id
      ${whereClause}
    `).get(...params);

    const workers = db.prepare(`
      SELECT wr.worker_name, COUNT(wr.id) as count
      FROM work_records wr
      WHERE wr.process_id = ?
      GROUP BY wr.worker_name
      ORDER BY count DESC
    `).all(processId);

    const completedItems = db.prepare('SELECT COUNT(DISTINCT item_id) as cnt FROM work_records WHERE process_id = ?').get(processId).cnt;
    const totalItems = db.prepare('SELECT COUNT(*) as cnt FROM items').get().cnt;

    res.json({
      processName: processName.name, records, workers, total: countRow.total,
      completedItems, totalItems, page: Number(page), limit: Number(limit)
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Workers list
app.get('/api/admin/workers', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const workers = db.prepare(`
      SELECT wr.worker_name as username,
        COUNT(wr.id) as total_completed,
        MAX(wr.completed_at) as last_active
      FROM work_records wr
      GROUP BY wr.worker_name
      ORDER BY total_completed DESC
    `).all();
    res.json(workers);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Worker detail
app.get('/api/admin/worker-detail/:workerName', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const workerName = req.params.workerName;

    const records = db.prepare(`
      SELECT wr.*, p.name as process_name,
        i.contract_no, i.customer_name, i.project_name, i.cabinet_type, i.cabinet_no, i.task_order_no, i.sn_no
      FROM work_records wr
      JOIN processes p ON wr.process_id = p.id
      JOIN items i ON wr.item_id = i.id
      WHERE wr.worker_name = ?
      ORDER BY wr.completed_at DESC
    `).all(workerName);

    const processBreakdown = db.prepare(`
      SELECT p.name, COUNT(wr.id) as count
      FROM work_records wr
      JOIN processes p ON wr.process_id = p.id
      WHERE wr.worker_name = ?
      GROUP BY p.id
      ORDER BY p.order_index
    `).all(workerName);

    const todayCount = db.prepare("SELECT COUNT(*) as cnt FROM work_records WHERE worker_name = ? AND date(completed_at) = date('now', 'localtime')").get(workerName).cnt;

    res.json({ workerName, records, processBreakdown, todayCount, total: records.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============ QR Code ============

app.get('/api/qr/:sn', (req, res) => {
  try {
    const item = db.prepare('SELECT * FROM items WHERE sn_no = ?').get(req.params.sn);
    if (!item) return res.status(404).json({ error: '未找到数据' });

    // QR code contains SN + the worker page URL
    // 自动使用请求来源的host（支持localhost/LAN IP/localtunnel等）
    const baseUrl = req.protocol + '://' + req.get('host');
    const qrData = baseUrl + '/index.html?sn=' + item.sn_no;

    QRCode.toBuffer(qrData, { width: 300, margin: 2 }, (err, buffer) => {
      if (err) return res.status(500).json({ error: '生成二维码失败' });
      res.setHeader('Content-Type', 'image/png');
      res.send(buffer);
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============ DOCX Export - WPS A4 Landscape ============
// 每行数据一页：上半部分显示6列信息，下半部分SN号转为二维码

// Generate DOCX with QR codes - A4 landscape, one item per page
app.post('/api/admin/generate-docx', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const items = db.prepare('SELECT * FROM items ORDER BY id').all();
    if (items.length === 0) return res.status(400).json({ error: '没有数据可生成' });

    // 使用请求中指定的基础地址，或自动使用请求来源的host
    const baseUrl = (req.query && req.query.baseUrl) || req.body?.baseUrl || (req.protocol + '://' + req.get('host'));
    const serverUrl = baseUrl;

    const children = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];

      // 生成二维码（SN号对应的链接）
      const qrPageUrl = serverUrl + '/index.html?sn=' + item.sn_no;
      const qrBuffer = await QRCode.toBuffer(qrPageUrl, { width: 250, margin: 2 });

      // ====== A4横向页面：每项一页 ======
      // 标题行
      children.push(new Paragraph({
        children: [new TextRun({ text: '生产工序追踪卡', size: 36, bold: true, color: '1a1a2e' })],
        alignment: AlignmentType.CENTER,
        spacing: { before: 200, after: 300 }
      }));

      // 信息表格（6列 + SN号）
      children.push(new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          new TableRow({
            children: [
              createInfoCell('合同号', item.contract_no),
              createInfoCell('客户名称', item.customer_name || '-'),
            ]
          }),
          new TableRow({
            children: [
              createInfoCell('项目名称', item.project_name),
              createInfoCell('柜型', item.cabinet_type),
            ]
          }),
          new TableRow({
            children: [
              createInfoCell('柜号', item.cabinet_no),
              createInfoCell('任务单号', item.task_order_no),
            ]
          }),
          new TableRow({
            children: [
              new TableCell({
                columnSpan: 2,
                children: [new Paragraph({
                  children: [
                    new TextRun({ text: 'SN号：', size: 24, bold: true, color: '4f6ef7' }),
                    new TextRun({ text: item.sn_no, size: 26, bold: true, color: 'c62828' })
                  ],
                  alignment: AlignmentType.CENTER,
                  spacing: { before: 80, after: 80 }
                })],
                borders: { top: { style: "single", size: 2, color: "4f6ef7" }, bottom: { style: "single", size: 2, color: "4f6ef7" }, left: { style: "single", size: 1, color: "e0e0e0" }, right: { style: "single", size: 1, color: "e0e0e0" } },
              })
            ]
          })
        ]
      }));

      // 间距
      children.push(new Paragraph({ spacing: { before: 300 } }));

      // 二维码（居中、大尺寸）
      children.push(new Paragraph({
        children: [new ImageRun({ data: qrBuffer, transformation: { width: 280, height: 280 } })],
        alignment: AlignmentType.CENTER,
        spacing: { before: 200, after: 100 }
      }));

      // 提示文字
      children.push(new Paragraph({
        children: [new TextRun({ text: '↑ 请生产人员扫描此二维码确认工序 ↑', size: 20, color: '888888' })],
        alignment: AlignmentType.CENTER,
        spacing: { before: 60, after: 200 }
      }));

      // 分页符（最后一项不加）
      if (i < items.length - 1) {
        children.push(new Paragraph({ children: [new PageBreak()] }));
      }
    }

    // 辅助函数：创建信息单元格
    function createInfoCell(label, value) {
      return new TableCell({
        children: [new Paragraph({
          children: [
            new TextRun({ text: label + '：', size: 22, color: '666666' }),
            new TextRun({ text: value || '-', size: 24, bold: true })
          ],
          spacing: { before: 120, after: 120 }
        })],
        borders: { top: { style: "single", size: 1, color: "e0e0e0" }, bottom: { style: "single", size: 1, color: "e0e0e0" }, left: { style: "single", size: 1, color: "e0e0e0" }, right: { style: "single", size: 1, color: "e0e0e0" } },
      });
    }

    const doc = new Document({
      sections: [{
        properties: {
          page: {
            size: {
              width: 16840,  // A4横向 297mm
              height: 11900  // A4横向 210mm
            },
            margin: {
              top: 600,
              bottom: 600,
              left: 800,
              right: 800
            }
          }
        },
        children
      }]
    });

    const buffer = await Packer.toBuffer(doc);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent('工序追踪卡_') + new Date().toISOString().slice(0, 10) + '.docx"');
    res.send(buffer);
  } catch (e) {
    console.error('DOCX generation error:', e);
    res.status(500).json({ error: '生成文档失败: ' + e.message });
  }
});

// ============ CSV Export ============

app.get('/api/admin/export', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const { type = 'all' } = req.query;
    let csv = '';

    if (type === 'all' || type === 'records') {
      csv = '\uFEFF工序记录\n';
      csv += '合同号,客户名称,项目名称,柜型,柜号,任务单号,SN号,工序名称,完成人员,完成时间\n';
      const records = db.prepare(`
        SELECT i.contract_no, i.customer_name, i.project_name, i.cabinet_type, i.cabinet_no, i.task_order_no, i.sn_no,
               p.name as process_name, wr.worker_name, wr.completed_at
        FROM work_records wr
        JOIN items i ON wr.item_id = i.id
        JOIN processes p ON wr.process_id = p.id
        ORDER BY wr.completed_at DESC
      `).all();

      records.forEach(r => {
        csv += `${r.contract_no},${r.customer_name},${r.project_name},${r.cabinet_type},${r.cabinet_no},${r.task_order_no},${r.sn_no},${r.process_name},${r.worker_name},${r.completed_at}\n`;
      });
    }

    if (type === 'all' || type === 'items') {
      if (csv) csv += '\n\n';
      csv += '\uFEFF全部数据\n';
      csv += '合同号,客户名称,项目名称,柜型,柜号,任务单号,SN号\n';
      const items = db.prepare('SELECT * FROM items ORDER BY id').all();
      items.forEach(item => {
        csv += `${item.contract_no},${item.customer_name},${item.project_name},${item.cabinet_type},${item.cabinet_no},${item.task_order_no},${item.sn_no}\n`;
      });
    }

    if (type === 'all' || type === 'workers') {
      if (csv) csv += '\n\n';
      csv += '\uFEFF人员统计\n';
      csv += '生产人员,完成工序总数\n';
      const workers = db.prepare(`
        SELECT wr.worker_name, COUNT(wr.id) as cnt
        FROM work_records wr
        GROUP BY wr.worker_name
        ORDER BY cnt DESC
      `).all();
      workers.forEach(w => {
        csv += `${w.worker_name},${w.cnt}\n`;
      });
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=production_data_${new Date().toISOString().slice(0, 10)}.csv`);
    res.send(csv);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============ Init admin ============
const adminExists = db.prepare("SELECT id FROM users WHERE role = 'admin'").get();
if (!adminExists) {
  const adminHash = crypto.createHash('sha256').update('admin123').digest('hex');
  db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run('admin', adminHash, 'admin');
  console.log('Admin account: admin / admin123');
}

// ============ Start ============
// Get local IP for display
const os = require('os');
const nets = os.networkInterfaces();
let localIP = 'localhost';
for (const name of Object.keys(nets)) {
  for (const net of nets[name]) {
    if (net.family === 'IPv4' && !net.internal) {
      localIP = net.address;
      break;
    }
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log('========================================');
  console.log('  生产工序追踪系统');
  console.log('  本地: http://localhost:' + PORT);
  console.log('  局域网: http://' + localIP + ':' + PORT);
  console.log('  管理员: admin / admin123');
  console.log('');
  console.log('  ★ 重要：生成WPS文档前，请通过局域网IP或');
  console.log('    公网地址访问admin.html，这样二维码里的');
  console.log('    链接才能被其他设备（手机/电脑）打开。');
  console.log('========================================');
});
