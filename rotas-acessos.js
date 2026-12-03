// rotas-acessos.js — logins que um administrador cria para outras pessoas
// Só funciona para quem o Super Admin liberou ("Pode criar logins"), respeitando o limite definido por ele.
// Cada login criado é um painel próprio (clientes e registros separados), igual aos criados pelo Super Admin.
const express = require('express');
const bcrypt  = require('bcryptjs');
const router  = express.Router();
const { db }  = require('./db');
const A = require('./auth');
const { auditar } = require('./util');
const { garantirModelos } = require('./mensagens');

router.use(A.autenticar, A.somenteAdmin, (req, res, next) => req.user.pode_criar_logins ? next()
  : res.status(403).json({ erro: 'Você não tem liberação para criar logins. Fale com o administrador do sistema.' }));

const dataOuNull = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
const intOuNull = v => (v === '' || v === null || v === undefined) ? null : Math.max(0, Math.floor(Number(v)) || 0);
const limpo = v => String(v || '').trim().toLowerCase() || null;

function validar(b, id) {
  const nome = String(b.nome || '').trim();
  const email = limpo(b.email), usuario = limpo(b.usuario);
  if (!nome) return 'Informe o nome.';
  if (!email && !usuario) return 'Informe o e-mail ou o usuário.';
  if (usuario && !/^[a-z0-9._-]{3,40}$/.test(usuario)) return 'Usuário: use de 3 a 40 letras, números, ponto, hífen ou _.';
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return 'E-mail inválido.';
  const dup = db.prepare(`SELECT id FROM users WHERE (lower(email) = ? OR lower(usuario) = ? OR lower(email) = ? OR lower(usuario) = ?) AND id <> ?`)
    .get(email || '#', email || '#', usuario || '#', usuario || '#', id || 0);
  if (dup) return 'Já existe um usuário com este e-mail ou nome de usuário.';
  return null;
}

const usados = adminId => db.prepare('SELECT COUNT(*) c FROM users WHERE criado_por = ?').get(adminId).c;
const meu = (req, id) => db.prepare(`SELECT * FROM users WHERE id = ? AND role = 'admin' AND criado_por = ?`).get(id, req.user.id);

router.get('/', (req, res) => {
  const lista = db.prepare(`
    SELECT u.id, u.nome, u.email, u.usuario, u.telefone, u.ativo, u.permissoes, u.limite_clientes, u.limite_registros,
           u.observacoes, u.acesso_ate, u.ultimo_acesso, u.criado_em,
           (SELECT COUNT(*) FROM clients c WHERE c.admin_id = u.id) AS clientes,
           (SELECT COUNT(*) FROM records r WHERE r.admin_id = u.id AND r.status <> 'cancelado') AS registros
    FROM users u WHERE u.criado_por = ? AND u.role = 'admin' ORDER BY u.nome`).all(req.user.id)
    .map(a => ({ ...a, permissoes: A.lerPermissoes(a.permissoes) }));
  res.json({ limite: req.user.limite_logins ?? null, usados: lista.length, lista });
});

router.post('/', (req, res) => {
  const b = req.body || {};
  const e = validar(b);
  if (e) return res.status(400).json({ erro: e });
  if (String(b.senha || '').length < 6) return res.status(400).json({ erro: 'A senha precisa ter pelo menos 6 caracteres.' });
  const limite = req.user.limite_logins;
  const criar = db.transaction(() => {
    if (limite != null && usados(req.user.id) >= limite) return null;
    return db.prepare(`INSERT INTO users (role, nome, email, usuario, telefone, senha_hash, ativo, permissoes, limite_clientes, limite_registros, observacoes, acesso_ate, criado_por, pode_criar_logins)
                       VALUES ('admin', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
      .run(String(b.nome).trim(), limpo(b.email), limpo(b.usuario), b.telefone || null, bcrypt.hashSync(String(b.senha), 10),
           b.ativo === false || b.ativo === 0 ? 0 : 1, JSON.stringify(A.lerPermissoes(JSON.stringify(b.permissoes || {}))),
           intOuNull(b.limite_clientes), intOuNull(b.limite_registros), b.observacoes || null, dataOuNull(b.acesso_ate), req.user.id);
  });
  const info = criar();
  if (!info) return res.status(400).json({ erro: 'Você já usou todos os ' + limite + ' login(s) liberados. Fale com o administrador do sistema para aumentar o limite.' });
  garantirModelos(info.lastInsertRowid);
  auditar(req, 'login_criado', 'users', info.lastInsertRowid, { nome: b.nome, email: b.email, usuario: b.usuario }, req.user.id);
  res.json({ id: info.lastInsertRowid });
});

router.put('/:id', (req, res) => {
  const id = Number(req.params.id);
  const atual = meu(req, id);
  if (!atual) return res.status(404).json({ erro: 'Login não encontrado.' });
  const b = req.body || {};
  const e = validar(b, id);
  if (e) return res.status(400).json({ erro: e });
  const ativo = b.ativo === false || b.ativo === 0 ? 0 : 1;
  const acesso = 'acesso_ate' in b ? dataOuNull(b.acesso_ate) : atual.acesso_ate;
  db.prepare(`UPDATE users SET nome=?, email=?, usuario=?, telefone=?, ativo=?, permissoes=?, limite_clientes=?, limite_registros=?, observacoes=?, acesso_ate=?, atualizado_em=? WHERE id=?`)
    .run(String(b.nome).trim(), limpo(b.email), limpo(b.usuario), b.telefone || null, ativo,
         JSON.stringify(A.lerPermissoes(JSON.stringify(b.permissoes || {}))),
         intOuNull(b.limite_clientes), intOuNull(b.limite_registros), b.observacoes || null, acesso, new Date().toISOString(), id);
  if (!ativo) A.encerrarSessoes(id);
  auditar(req, 'login_editado', 'users', id, { nome: b.nome, ativo: { de: atual.ativo, para: ativo }, acesso_ate: { de: atual.acesso_ate, para: acesso } }, req.user.id);
  res.json({ ok: true });
});

router.post('/:id/status', (req, res) => {
  const id = Number(req.params.id);
  const atual = meu(req, id);
  if (!atual) return res.status(404).json({ erro: 'Login não encontrado.' });
  const ativo = req.body.ativo ? 1 : 0;
  db.prepare('UPDATE users SET ativo = ?, atualizado_em = ? WHERE id = ?').run(ativo, new Date().toISOString(), id);
  if (!ativo) A.encerrarSessoes(id);
  auditar(req, ativo ? 'login_ativado' : 'login_bloqueado', 'users', id, { nome: atual.nome }, req.user.id);
  res.json({ ok: true });
});

router.post('/:id/senha', (req, res) => {
  const id = Number(req.params.id);
  const atual = meu(req, id);
  if (!atual) return res.status(404).json({ erro: 'Login não encontrado.' });
  const senha = String(req.body.senha || '');
  if (senha.length < 6) return res.status(400).json({ erro: 'A senha precisa ter pelo menos 6 caracteres.' });
  db.prepare('UPDATE users SET senha_hash = ?, atualizado_em = ? WHERE id = ?').run(bcrypt.hashSync(senha, 10), new Date().toISOString(), id);
  A.encerrarSessoes(id);
  auditar(req, 'login_senha', 'users', id, { nome: atual.nome }, req.user.id);
  res.json({ ok: true });
});

// Excluir só quando o login ainda não tem clientes (para ninguém perder dados por engano).
// Com clientes, quem exclui é o Super Admin.
router.delete('/:id', (req, res) => {
  const id = Number(req.params.id);
  const atual = meu(req, id);
  if (!atual) return res.status(404).json({ erro: 'Login não encontrado.' });
  const n = db.prepare('SELECT COUNT(*) c FROM clients WHERE admin_id = ?').get(id).c;
  if (n) return res.status(400).json({ erro: 'Este login já tem ' + n + ' cliente(s) cadastrado(s). Para não perder dados, bloqueie o acesso ou peça ao administrador do sistema para excluir.' });
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  auditar(req, 'login_excluido', 'users', id, { nome: atual.nome }, req.user.id);
  res.json({ ok: true });
});

module.exports = router;
