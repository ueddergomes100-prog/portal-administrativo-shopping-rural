// Vendas do UniPlus para o Clube (docs/CLUBE_LEITURA_VENDAS.md). Roda dentro do conector, na máquina da loja.
//
// SÓ LÊ. A conexão abre em modo somente leitura, cada consulta roda numa transação READ ONLY que é sempre
// desfeita, com tempo limite, e o texto precisa ser um único SELECT.
//
// Fica desligado até existir UNIPLUS_DB_URL no .env desta máquina e os arquivos com as consultas:
//   connector/consultas/vendas.sql          vendas FECHADAS com CPF a partir de $1 (data e hora); ou, com $2 (lista
//                                           de chaves de nota), essas vendas: é o "Esqueci de falar o CPF" do app
//       colunas: id, key, at, cpf, status ('finalizada' | 'cancelada'), total, discount, items (JSON [{sku, qty, total}])
//       em ordem de `at`, no máximo 200 linhas
//   connector/consultas/vendas-abertas.sql  quem está comprando AGORA e já tem CPF: os pedidos do vendedor que
//                                           esperam o caixa (e a venda aberta no caixa, se um dia o banco mostrar)
//       colunas: id, pdv, pedido (número do pedido), cpf, total, cancelado (verdadeiro = cancelado há pouco)
//
// Conferir sem mandar nada ao portal: npm run vendas:testar
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PAGE = 200;
const HOUR = 3600_000;
const OVERLAP = 30 * 60_000;      // relê os últimos 30 min: venda que demorou a ser gravada não se perde, nem a de um
                                  // caixa com o relógio certo quando outro está adiantado (na loja, um está uns 5 min)
const RECHECK_DAYS = 10;          // e, a cada hora, os últimos 10 dias: devolução
const digits = v => String(v ?? '').replace(/\D/g, '');

// Barra qualquer coisa que não seja uma consulta só. (A transação READ ONLY já impede gravar; isto evita engano.)
export function assertReadOnly(sql, name) {
  const text = sql.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(text) || text.includes(';')) throw new Error(`${name}: precisa ser uma consulta só, começando com SELECT.`);
  if (/\b(insert|update|delete|alter|create|drop|truncate|grant|revoke|vacuum|copy|call|do|into)\b/i.test(text.replace(/'[^']*'|"[^"]*"/g, ''))) {
    throw new Error(`${name}: só é permitido ler. Tire o comando que muda o banco.`);
  }
  return text;
}

export function loadQueries(dir = path.join(HERE, 'consultas')) {
  const read = file => {
    const full = path.join(dir, file);
    return fs.existsSync(full) ? assertReadOnly(fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, ''), file) : null;
  };
  return { closed: read('vendas.sql'), open: read('vendas-abertas.sql') };
}

// Conexão com o PostgreSQL do UniPlus. O pacote `pg` só é carregado aqui (a nuvem não precisa dele).
export async function connectDatabase(url) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({
    connectionString: url, max: 1, connectionTimeoutMillis: 8000, idleTimeoutMillis: 60_000,
    application_name: 'portal-shopping-rural (so leitura)',
    options: '-c default_transaction_read_only=on -c statement_timeout=15000'
  });
  pool.on('error', () => {}); // conexão parada que caiu: a próxima consulta abre outra
  return {
    async query(text, params = []) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN TRANSACTION READ ONLY');
        return (await client.query(text, params)).rows;
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    },
    close: () => pool.end()
  };
}

const iso = value => {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) throw new Error('A coluna "at" não veio como data e hora.');
  return d.toISOString();
};

export function mapSale(row) {
  const items = typeof row.items === 'string' ? JSON.parse(row.items) : row.items;
  return {
    id: String(row.id), at: iso(row.at), cpf: digits(row.cpf), status: String(row.status || '').trim().toLowerCase(),
    total: Number(row.total), discount: Number(row.discount) || 0,
    items: (items || []).map(i => ({ sku: String(i.sku ?? '').trim(), qty: Number(i.qty) || 0, total: Number(i.total) || 0 }))
  };
}

// db: { query }, post(caminho, corpo), stateFile: onde fica guardado até onde já leu.
export function createSalesSync({ db, queries, post, stateFile, now = Date.now }) {
  let cursor = null, recheckedAt = 0;
  const sent = new Map(); // id da venda -> como foi enviada por último
  try { cursor = Date.parse(JSON.parse(fs.readFileSync(stateFile, 'utf8')).cursor) || null; } catch { /* primeira vez */ }

  // Vendas fechadas: manda só as novas e as que mudaram.
  async function closed() {
    const recheck = now() - recheckedAt > HOUR;
    const start = now() - RECHECK_DAYS * 24 * HOUR;
    let from = cursor === null ? start : recheck ? Math.min(cursor, start) : cursor - OVERLAP;
    let count = 0, newest = cursor ?? start;
    for (;;) {
      const sales = (await db.query(queries.closed, [new Date(from).toISOString(), null])).map(mapSale);
      const fresh = sales.filter(s => s.cpf.length === 11 && sent.get(s.id) !== JSON.stringify(s));
      if (fresh.length) {
        const result = await post('/api/connector/uniplus/sales', { sales: fresh });
        for (const e of result?.errors || []) console.error(`[clube] venda ${e.id} não entrou: ${e.error}`);
        for (const s of fresh) sent.set(s.id, JSON.stringify(s));
        count += fresh.length;
      }
      const last = sales.length ? Date.parse(sales.at(-1).at) : from;
      newest = Math.max(newest, last);
      // Página cheia: continua de onde parou. (Data igual em todas = não dá para andar; melhor parar do que travar.)
      if (sales.length < PAGE || last <= from) break;
      from = last;
    }
    cursor = newest;
    if (recheck) recheckedAt = now();
    if (sent.size > 20_000) for (const id of [...sent.keys()].slice(0, 10_000)) sent.delete(id);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ cursor: new Date(cursor).toISOString() }));
    return count;
  }

  // Vendas abertas: avisa o portal só quando a lista muda, e a cada 2 min enquanto houver alguém no caixa.
  // O valor da venda muda a cada item passado: sozinho, ele só é reenviado a cada 20 s.
  let lastOpen = '', lastTotals = '', lastOpenAt = 0;
  async function open() {
    const rows = await db.query(queries.open);
    const list = rows.map(r => ({ id: String(r.id), pdv: String(r.pdv ?? ''), order: String(r.pedido ?? ''), cpf: digits(r.cpf), total: Number(r.total) || 0, canceled: r.cancelado === true }))
      .filter(r => r.cpf.length === 11).sort((a, b) => a.id.localeCompare(b.id)).slice(0, 50);
    const key = list.map(r => `${r.id}/${r.pdv}/${r.cpf}/${r.canceled}`).join(), totals = list.map(r => r.total).join();
    if (key === lastOpen && (!list.length || now() - lastOpenAt < (totals === lastTotals ? 120_000 : 20_000))) return false;
    await post('/api/connector/uniplus/checkout', { open: list });
    lastOpen = key; lastTotals = totals; lastOpenAt = now();
    return true;
  }

  // Notas que o sócio lançou no app porque esqueceu de falar o CPF. O portal diz quais procurar; aqui acha a venda
  // pela chave. De hora em hora pede de novo as já lançadas, para tirar os pontos de quem devolveu ou cancelou.
  let receiptsAt = 0;
  async function receipts() {
    const recheck = now() - receiptsAt > HOUR;
    const { receipts: wanted = [] } = await post('/api/connector/uniplus/receipts', { results: [], recheck });
    for (let i = 0; i < wanted.length; i += 50) {
      const part = wanted.slice(i, i + 50);
      const rows = await db.query(queries.closed, [null, part.map(r => r.key)]);
      const found = new Map(rows.map(row => [String(row.key).trim(), mapSale(row)]));
      await post('/api/connector/uniplus/receipts', { results: part.map(r => ({ id: r.id, sale: found.get(r.key) || null })) });
    }
    if (recheck) receiptsAt = now();
    return wanted.length;
  }
  return { closed, open, receipts };
}

// Repete `fn` a cada `ms`, sem encavalar. Em falha, espera cada vez mais (até 5 min) e avisa uma vez só no log.
function loop(name, ms, fn) {
  let failures = 0;
  const run = async () => {
    try {
      await fn();
      if (failures) console.log(`[clube] ${name}: voltou a funcionar.`);
      failures = 0;
    } catch (error) {
      if (!failures++) console.error(`[clube] ${name}: ${error.message}`);
    }
    setTimeout(run, failures ? Math.min(300_000, ms * 2 ** Math.min(failures, 8)) : ms);
  };
  run();
}

export async function startSales({ databaseUrl, portalUrl, token, dataDir, salesSeconds = 60, openSeconds = 3, receiptSeconds = 20 }) {
  if (!databaseUrl) return;
  const queries = loadQueries();
  if (!queries.closed) return console.log('[clube] falta connector/consultas/vendas.sql: as vendas ainda não são lidas (docs/CLUBE_LEITURA_VENDAS.md).');
  const db = await connectDatabase(databaseUrl);
  const post = async (route, body) => {
    const response = await fetch(portalUrl + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(60_000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Portal respondeu ${response.status}`);
    return payload;
  };
  const sync = createSalesSync({ db, queries, post, stateFile: path.join(dataDir, 'conector-vendas.json') });
  loop('vendas', salesSeconds * 1000, async () => {
    const n = await sync.closed();
    if (n) console.log(`[clube] ${n} venda(s) com CPF enviada(s).`);
  });
  loop('notas', receiptSeconds * 1000, sync.receipts);
  if (queries.open) loop('pedidos', openSeconds * 1000, sync.open);
  console.log(`[clube] lendo as vendas a cada ${salesSeconds}s${queries.open ? ` e os pedidos a cada ${openSeconds}s` : ' (sem os pedidos do vendedor: o caixa digita o CPF na janela do clube)'}.`);
}

// npm run vendas:testar — roda as consultas e mostra o que veio, com o CPF escondido. Não manda nada.
async function selfTest() {
  await import('../server/config.js'); // carrega o .env
  const url = process.env.UNIPLUS_DB_URL;
  if (!url) throw new Error('Falta UNIPLUS_DB_URL no .env desta máquina.');
  const queries = loadQueries();
  if (!queries.closed) throw new Error('Falta o arquivo connector/consultas/vendas.sql.');
  const db = await connectDatabase(url);
  const hide = cpf => (cpf.length === 11 ? `***.${cpf.slice(3, 6)}.***-**` : '(CPF incompleto)');
  try {
    const sales = (await db.query(queries.closed, [new Date(Date.now() - 7 * 24 * HOUR).toISOString(), null])).map(mapSale);
    console.log(`Vendas fechadas com CPF nos últimos 7 dias (até ${PAGE}): ${sales.length}`);
    for (const s of sales.slice(-5)) console.log(' ', s.id, s.at, hide(s.cpf), s.status, 'total', s.total, 'desconto', s.discount, `itens ${s.items.length}`);
    const problems = [
      sales.some(s => !['finalizada', 'cancelada'].includes(s.status)) && 'status precisa ser "finalizada" ou "cancelada"',
      sales.some(s => !Number.isFinite(s.total)) && 'total não veio como número',
      sales.some(s => !s.items.length) && 'há venda sem itens',
      sales.some((s, i) => i && s.at < sales[i - 1].at) && 'as vendas não estão em ordem de "at"',
      sales.length > PAGE && `a consulta trouxe mais de ${PAGE} linhas (falta o LIMIT)`
    ].filter(Boolean);
    console.log(problems.length ? `ACERTAR: ${problems.join('; ')}.` : 'Consulta das vendas: certa.');
    if (queries.open) {
      const open = await db.query(queries.open);
      console.log(`Pedidos com CPF esperando o caixa agora: ${open.filter(o => !o.cancelado).length} (e ${open.filter(o => o.cancelado).length} cancelado(s) há pouco)`);
      for (const o of open.slice(0, 5)) console.log(' ', o.id, 'número', o.pedido, hide(digits(o.cpf)), 'total', o.total, o.cancelado ? 'cancelado' : '');
    } else console.log('Sem connector/consultas/vendas-abertas.sql: o caixa vai digitar o CPF na janela do clube.');
  } finally { await db.close(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  selfTest().catch(error => { console.error(error.message); process.exitCode = 1; });
}
