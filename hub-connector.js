// hub-connector.js — Conector do SuperSaaS para o Controle Fácil
// Deixa o SuperSaaS (painel central) enxergar e controlar os ADMINISTRADORES deste sistema
// (cada administrador é um cliente que paga o Controle Fácil).
// Protegido por um token secreto (variável de ambiente HUB_TOKEN). Sem HUB_TOKEN, o conector fica desligado.
// Contrato /api/hub/v1: ping, overview, criar acesso, suspender/reativar, renovar, trocar senha, mudar mensalidade.
//
// O Controle Fácil não guardava quanto cada administrador paga. A mensalidade fica numa tabela só do
// conector (hub_planos), sem mexer nas tabelas do sistema. Sem valor cadastrado, usa HUB_PRECO_PADRAO (se houver).
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db } = require('./db');
const A = require('./auth');
const { auditar, hoje } = require('./util');
const { garantirModelos } = require('./mensagens');

const SYSTEM = { key: 'controlefacil', label: 'Controle Fácil', unit: 'recebimentos', client_word: 'administrador', login_path: '/' };
const router = express.Router();

db.exec(`CREATE TABLE IF NOT EXISTS hub_planos (
  user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plano         TEXT,
  valor         REAL,
  atualizado_em TEXT
)`);

// ---------- utilidades ----------
const todayBR = () => hoje();
function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const total = (m - 1) + n, ny = y + Math.floor(total / 12), nm = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${String(nm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}
function addDays(dateStr, n) { return new Date(Date.parse(dateStr + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10); }
function cleanPhone(v) {
  const n = String(v || '').replace(/\D/g, '');
  if (n.length === 10 || n.length === 11) return '55' + n;
  if (n.startsWith('55') && (n.length === 12 || n.length === 13)) return n;
  return null;
}
function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest(), hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
const precoPadrao = () => { const v = Number(String(process.env.HUB_PRECO_PADRAO || '').replace(',', '.')); return v > 0 ? v : null; };
const isoZ = v => !v ? null : /T/.test(v) ? v : String(v).replace(' ', 'T') + 'Z';
// o registro de ações do Controle Fácil mostra quem fez: "SuperSaaS"
const ATOR = { user: { id: null, nome: 'SuperSaaS', role: 'superadmin' }, headers: {}, ip: 'supersaas', socket: {} };
const registrar = (acao, id, det) => { try { auditar(ATOR, acao, 'users', id, det || null, id); } catch (_) { /* nunca derruba */ } };

// ---------- autenticação por token ----------
router.use((req, res, next) => {
  const secret = process.env.HUB_TOKEN;
  if (!secret) return res.status(404).json({ error: 'Conector desligado (defina HUB_TOKEN).' });
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token || !safeEq(token, secret)) return res.status(401).json({ error: 'Token inválido.' });
  next();
});

// ---------- leitura ----------
function buildTenants() {
  const today = todayBR(), monthStart = today.slice(0, 8) + '01', padrao = precoPadrao();
  const admins = db.prepare(`SELECT u.*, h.plano AS hub_plano, h.valor AS hub_valor FROM users u LEFT JOIN hub_planos h ON h.user_id = u.id
                             WHERE u.role = 'admin' ORDER BY u.criado_em DESC`).all();
  const agg = new Map(db.prepare(`
    SELECT admin_id,
      SUM(CASE WHEN data_pagamento = @today THEN 1 ELSE 0 END) at_, SUM(CASE WHEN data_pagamento = @today THEN valor ELSE 0 END) vt,
      COUNT(*) am, SUM(valor) vm, MAX(registrado_em) la
    FROM payments WHERE data_pagamento >= @ms AND data_pagamento <= @today GROUP BY admin_id`).all({ today, ms: monthStart }).map(r => [r.admin_id, r]));
  const lastPay = new Map(db.prepare('SELECT admin_id, MAX(registrado_em) la FROM payments GROUP BY admin_id').all().map(r => [r.admin_id, r.la]));
  const clientes = new Map(db.prepare('SELECT admin_id, COUNT(*) n FROM clients GROUP BY admin_id').all().map(r => [r.admin_id, r.n]));
  return admins.map(u => {
    const a = agg.get(u.id) || {};
    const lp = isoZ(lastPay.get(u.id)), la = isoZ(u.ultimo_acesso);
    const last = [lp, la].filter(Boolean).sort().pop() || null;
    return {
      id: String(u.id), name: u.nome, slug: u.usuario || null, plan: u.hub_plano || 'padrão', active: !!u.ativo,
      expires_at: u.acesso_ate || null, price: u.hub_valor != null ? Number(u.hub_valor) : padrao,
      phone: cleanPhone(u.telefone), email: u.email || u.usuario || null, created_at: isoZ(u.criado_em),
      stats: { activity_today: a.at_ || 0, volume_today: Math.round((a.vt || 0) * 100) / 100, activity_month: a.am || 0, volume_month: Math.round((a.vm || 0) * 100) / 100,
        last_activity: last, clients: clientes.get(u.id) || 0 }
    };
  });
}

router.get('/ping', (req, res) => res.json({ ok: true, ...SYSTEM, version: 1, time: new Date().toISOString() }));
router.get('/overview', (req, res) => res.json({ system: SYSTEM, generated_at: new Date().toISOString(), tenants: buildTenants() }));

// ---------- ações ----------
function findAdmin(req, res) {
  const u = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'admin'").get(Number(req.params.id));
  if (!u) { res.status(404).json({ error: 'Administrador não encontrado.' }); return null; }
  return u;
}
function salvarPreco(id, valor, plano) {
  db.prepare(`INSERT INTO hub_planos (user_id, plano, valor, atualizado_em) VALUES (?, ?, ?, ?)
              ON CONFLICT(user_id) DO UPDATE SET plano = COALESCE(excluded.plano, hub_planos.plano), valor = excluded.valor, atualizado_em = excluded.atualizado_em`)
    .run(id, plano || null, valor, new Date().toISOString());
}

// criar acesso (mesmas regras da tela do Super Admin)
router.post('/tenants', (req, res) => {
  const { name, email, password, plan, expires_at, phone, price } = req.body || {};
  const nome = String(name || '').trim(), mail = String(email || '').trim().toLowerCase();
  if (nome.length < 2) return res.status(400).json({ error: 'Informe o nome do administrador.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return res.status(400).json({ error: 'E-mail inválido.' });
  if (!password || String(password).length < 6) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
  if (db.prepare('SELECT 1 FROM users WHERE lower(email) = ? OR lower(usuario) = ?').get(mail, mail)) return res.status(409).json({ error: 'Já existe um usuário com esse e-mail.' });
  const exp = /^\d{4}-\d{2}-\d{2}$/.test(String(expires_at || '')) ? expires_at : addMonths(todayBR(), 1);
  const id = db.transaction(() => {
    const uid = db.prepare(`INSERT INTO users (role, nome, email, telefone, senha_hash, ativo, permissoes, acesso_ate) VALUES ('admin', ?, ?, ?, ?, 1, ?, ?)`)
      .run(nome, mail, phone ? String(phone).trim() : null, bcrypt.hashSync(String(password), 10), JSON.stringify(A.PERMISSOES_PADRAO), exp).lastInsertRowid;
    garantirModelos(uid);
    if (Number(price) > 0 || plan) salvarPreco(uid, Number(price) > 0 ? Number(price) : null, plan || null);
    return uid;
  })();
  registrar('admin_criado', id, { nome, email: mail, por: 'SuperSaaS' });
  res.status(201).json({ id: String(id), slug: null, email: mail, expires_at: exp });
});

// bloquear / desbloquear (encerra as sessões, igual ao painel)
router.post('/tenants/:id/status', (req, res) => {
  const u = findAdmin(req, res); if (!u) return;
  const ativo = req.body && req.body.active ? 1 : 0;
  db.prepare('UPDATE users SET ativo = ?, atualizado_em = ? WHERE id = ?').run(ativo, new Date().toISOString(), u.id);
  if (!ativo) A.encerrarSessoes(u.id);
  registrar(ativo ? 'admin_ativado' : 'admin_bloqueado', u.id, { por: 'SuperSaaS' });
  res.json({ ok: true, active: !!ativo });
});

// renovar: soma a partir do vencimento atual (se ainda não venceu) ou de hoje
router.post('/tenants/:id/renew', (req, res) => {
  const u = findAdmin(req, res); if (!u) return;
  const b = req.body || {}, today = todayBR();
  let next;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(b.date || ''))) next = b.date;
  else {
    const base = u.acesso_ate && u.acesso_ate > today ? u.acesso_ate : today;
    next = b.days ? addDays(base, Math.max(1, Math.min(3650, Number(b.days) || 30))) : addMonths(base, Math.max(1, Math.min(36, Number(b.months) || 1)));
  }
  if (next < today) return res.status(400).json({ error: 'A nova data já passou.' });
  db.prepare('UPDATE users SET acesso_ate = ?, atualizado_em = ? WHERE id = ?').run(next, new Date().toISOString(), u.id);
  registrar('admin_renovado', u.id, { de: u.acesso_ate || null, para: next, por: 'SuperSaaS' });
  res.json({ ok: true, expires_at: next });
});

// nova senha (encerra as sessões abertas)
router.post('/tenants/:id/password', (req, res) => {
  const u = findAdmin(req, res); if (!u) return;
  const pw = String((req.body && req.body.password) || '');
  if (pw.length < 6) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
  db.prepare('UPDATE users SET senha_hash = ?, atualizado_em = ? WHERE id = ?').run(bcrypt.hashSync(pw, 10), new Date().toISOString(), u.id);
  A.encerrarSessoes(u.id);
  registrar('senha_redefinida', u.id, { por: 'SuperSaaS' });
  res.json({ ok: true });
});

// mudar a mensalidade (e o nome do plano, se vier)
router.post('/tenants/:id/price', (req, res) => {
  const u = findAdmin(req, res); if (!u) return;
  const b = req.body || {}; const v = Number(b.price);
  if (!(v >= 0) || v > 100000) return res.status(400).json({ error: 'Valor inválido.' });
  salvarPreco(u.id, Math.round(v * 100) / 100, b.plan ? String(b.plan).slice(0, 40) : null);
  registrar('mensalidade_alterada', u.id, { valor: v, por: 'SuperSaaS' });
  res.json({ ok: true, price: Math.round(v * 100) / 100 });
});

module.exports = router;
