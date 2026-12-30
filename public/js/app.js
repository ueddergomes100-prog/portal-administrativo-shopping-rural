// Inicialização, rotas (#/area/id), navegação lateral e delegação de eventos.
// Cada tela é um módulo em js/views/ com: { id, title, icon, roles?, load, render, open?, actions?, forms? }.
import { get, post } from './api.js';
import { initAuth, storedSession, signOut, authMode } from './auth.js';
import { esc, icon, initials, toast, closeLayers, closeTopLayer, formData, formError, errorState, loading, keepingFocus } from './ui.js';
import { startLive } from './live.js';
import { refreshPush, disablePush, listenForPushClicks } from './push.js';
import { ROLES, MARKETS } from '../shared/domain.js';
import { renderLogin } from './views/login.js';
import dashboard from './views/dashboard.js';
import products from './views/products.js';
import queue from './views/queue.js';
import promotions from './views/promotions.js';
import orders from './views/orders.js';
import campaigns from './views/campaigns.js';
import arts from './views/arts.js';
import leads from './views/leads.js';
import media from './views/media-metrics.js';
import integrations from './views/integrations.js';
import team from './views/team.js';
import historyView from './views/history.js';
import account from './views/account.js';
import agenda from './views/agenda.js';
import channelsView from './views/channels.js';
import settingsHub from './views/settings-hub.js';
import catalogGrid from './views/catalog-grid.js';
import shippingView from './views/shipping.js';
import shopeeSheetView from './views/shopee-sheet.js';
import categoriesView from './views/categories.js';
import siteCampaignView from './views/site-campaign.js';
import clubDeskView from './views/club-desk.js';
import clubRulesView from './views/club-rules.js';

const VIEWS = [dashboard, products, queue, promotions, orders, agenda, campaigns, arts, leads, media, channelsView, integrations, team, historyView, account, settingsHub, catalogGrid, shippingView, categoriesView, siteCampaignView, shopeeSheetView, clubDeskView, clubRulesView];
const BY_ID = Object.fromEntries(VIEWS.map(v => [v.id, v]));

// Menu de cada papel: só o que a pessoa usa no dia a dia. O resto fica em "Ajustes" (e continua
// acessível pelos links das telas). Poucas opções, com nomes do dia a dia, para ninguém se perder.
const DAILY = ['inicio', 'produtos', 'fila', 'pedidos', 'promocoes'];
const PROMO = ['agenda', 'campanhas', 'artes', 'leads', 'midia'];
const CLUB = ['caixa', 'clube'];
const MENU = {
  owner: [['Dia a dia', DAILY], ['Clube Shopping Rural', CLUB], ['Divulgação', PROMO]],
  manager: [['Dia a dia', DAILY], ['Clube Shopping Rural', CLUB], ['Divulgação', PROMO]],
  cashier: [['No caixa', ['caixa', 'conta']]],
  marketing: [['Dia a dia', ['inicio', 'artes', 'agenda']], ['Divulgação', ['campanhas', 'promocoes', 'leads', 'midia']]],
  site: [['Dia a dia', ['inicio', 'fila', 'planilha-shopee', 'pedidos', 'artes']], ['Para consultar', ['produtos', 'promocoes', 'agenda', 'caixa']]]
};

// Letra maior: preferência guardada só neste aparelho.
const TEXT_KEY = 'sr-letra-grande';
function applyTextSize(big) {
  document.documentElement.classList.toggle('big-text', big);
  document.querySelectorAll('[data-action=text-size]').forEach(b => b.setAttribute('aria-pressed', String(big)));
}
try { applyTextSize(localStorage.getItem(TEXT_KEY) === '1'); } catch {}

// Janela pequena do caixa (#/caixa › "Deixar sempre na frente"): só o conteúdo, sem menu.
document.documentElement.classList.toggle('mini', new URLSearchParams(location.search).has('mini'));

const app = {
  config: null,
  user: null,
  workflow: { split: false, autopilot: false }, // "Cada um faz a sua parte" (Ajustes → Equipe); vem do servidor em /auth/me
  route: { name: 'inicio', id: null },
  data: null,
  viewState: {},       // estado de filtros por tela (sobrevive à troca de tela)
  todoCount: 0,
  cache: new Map()
};

// ---------------------------------------------------------------------------
// Contexto entregue às telas
// ---------------------------------------------------------------------------
function ctx() {
  const view = BY_ID[app.route.name];
  return {
    user: app.user,
    workflow: app.workflow,
    config: app.config,
    route: app.route,
    data: app.data,
    changed: onLiveChange,
    state: (app.viewState[view.id] ??= {}),
    refresh,
    rerender,
    navigate,
    lookup,
    invalidate,
    refreshBadges,
    setWorkflow(workflow) { app.workflow = { split: workflow?.split === true, autopilot: workflow?.autopilot === true }; }
  };
}

// Listas usadas em vários formulários (pessoas, campanhas, promoções). Cache de 60 s.
async function lookup(name) {
  const hit = app.cache.get(name);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  const loaders = {
    users: () => get('/users').then(r => r.users),
    campaigns: () => get('/campaigns').then(r => r.records),
    promotions: () => get('/promotions').then(r => r.records),
    channels: () => get('/settings/channels').then(r => r.channels),
    categories: () => get('/settings/categories').then(r => r.items)
  };
  const value = await loaders[name]();
  app.cache.set(name, { at: Date.now(), value });
  return value;
}
function invalidate(...names) {
  if (!names.length) app.cache.clear();
  names.forEach(n => app.cache.delete(n));
}

// ---------------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------------
// Formato: #/area, #/area/id ou #/area?chave=valor (filtro inicial vindo de outro lugar).
function parseHash() {
  const [path, search = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const [name, id] = path.split('/');
  return { name: BY_ID[name] ? name : 'inicio', id: id ? decodeURIComponent(id) : null, query: Object.fromEntries(new URLSearchParams(search)) };
}

export function navigate(hash, { replace = false } = {}) {
  const target = '#/' + hash.replace(/^#?\/?/, '');
  if (location.hash === target) return onRoute();
  if (replace) history.replaceState(null, '', target);
  else location.hash = target;
  if (replace) onRoute();
}

// O Caixa só usa a janela do clube e a própria conta (o servidor recusa o resto).
const CASHIER_VIEWS = ['caixa', 'conta'];
const homeOf = () => (app.user.role === 'cashier' ? 'caixa' : 'inicio');
function allowed(view) {
  if (app.user.role === 'cashier') return CASHIER_VIEWS.includes(view.id);
  return !view.roles || view.roles.includes(app.user.role);
}

let renderSeq = 0;
async function onRoute() {
  if (!app.user) return; // ainda na tela de entrada
  const next = parseHash();
  const view = BY_ID[next.name];
  if (!allowed(view)) return navigate(homeOf(), { replace: true });
  const sameView = next.name === app.route.name && app.data !== null && JSON.stringify(next.query) === JSON.stringify(app.route.query);
  app.route = next;
  paintNav();
  document.title = `${view.title} · Shopping Rural`;
  if (!sameView) {
    closeLayers({ restoreFocus: false });
    await refresh({ scrollTop: true });
    if (view.enter && app.data !== null) {
      try { await view.enter(ctx()); } catch (error) { toast(error.message, 'danger'); }
    }
  } else if (!next.id) {
    closeLayers({ restoreFocus: false });
  }
  if (next.id && view.open) {
    try { await view.open(ctx(), next.id); } catch (error) { toast(error.message, 'danger'); }
  }
}

// Algumas telas atualizam a lista enquanto a pessoa digita. Como a renderização troca o
// conteúdo inteiro de <main>, guardamos o campo ativo para devolvê-lo ao mesmo lugar —
// especialmente importante no celular, onde perder o foco fecha o teclado.
function saveInputFocus(input) {
  if (!input || document.activeElement !== input) return null;
  return {
    id: input.id,
    input: input.dataset.input,
    start: typeof input.selectionStart === 'number' ? input.selectionStart : null,
    end: typeof input.selectionEnd === 'number' ? input.selectionEnd : null
  };
}

function restoreInputFocus(main, focus) {
  if (!focus || document.activeElement !== document.body) return;
  const selector = focus.id ? `#${CSS.escape(focus.id)}` : `[data-input="${CSS.escape(focus.input || '')}"]`;
  const input = main.querySelector(selector);
  if (!input) return;
  input.focus({ preventScroll: true });
  if (focus.start !== null && typeof input.setSelectionRange === 'function') {
    input.setSelectionRange(focus.start, focus.end ?? focus.start);
  }
}

async function refresh({ scrollTop = false, preserveFocus } = {}) {
  const view = BY_ID[app.route.name];
  const seq = ++renderSeq;
  const main = document.getElementById('main');
  const focus = saveInputFocus(preserveFocus);
  if (app.data === null || scrollTop) main.innerHTML = loading();
  try {
    const data = await view.load(ctx());
    if (seq !== renderSeq) return;
    app.data = data;
    if (scrollTop) main.innerHTML = view.render(ctx());
    else patchMain(main, view.render(ctx()));
    restoreInputFocus(main, focus);
    // Animação de entrada só ao trocar de tela (não a cada clique que redesenha a mesma tela).
    if (scrollTop) {
      main.classList.remove('is-entering');
      void main.offsetWidth;
      main.classList.add('is-entering');
      // Terminou de entrar: sem isto, cada pedaço atualizado depois (telas ao vivo) piscaria de novo.
      setTimeout(() => { if (seq === renderSeq) main.classList.remove('is-entering'); }, 1200);
    }
  } catch (error) {
    if (seq !== renderSeq) return;
    app.data = null;
    main.innerHTML = errorState(error.message);
  }
  if (scrollTop) {
    window.scrollTo({ top: 0 });
    main.focus({ preventScroll: true });
  }
}

function rerender() {
  const view = BY_ID[app.route.name];
  if (app.data !== null) patchMain(document.getElementById('main'), view.render(ctx()));
}

// Redesenho da mesma tela (busca, filtro, marcar…): troca só os blocos que mudaram. Trocar a tela
// inteira a cada letra fazia tudo piscar e reiniciava o campo onde a pessoa estava digitando.
// O que a pessoa já mexeu (texto digitado, caixinha marcada, opção escolhida) vira atributo antes
// de comparar, para não contar como "mudou".
function syncFormAttributes(root) {
  root.querySelectorAll('input, textarea, select').forEach(el => {
    if (el.type === 'checkbox' || el.type === 'radio') el.toggleAttribute('checked', el.checked);
    else if (el.tagName === 'SELECT') [...el.options].forEach(o => o.toggleAttribute('selected', o.selected));
    else if (el.tagName === 'TEXTAREA') el.textContent = el.value;
    else el.setAttribute('value', el.value);
  });
}
function patchMain(main, html) {
  syncFormAttributes(main);
  const next = document.createElement('div');
  next.innerHTML = html;
  syncFormAttributes(next); // os dois lados do mesmo jeito (ex.: primeira opção da lista já escolhida)
  const before = [...main.children];
  const after = [...next.children];
  after.forEach((node, i) => {
    const old = before[i];
    if (!old) main.append(node);
    else if (!old.isEqualNode(node)) old.replaceWith(node);
  });
  before.slice(after.length).forEach(node => node.remove());
}

// ---------------------------------------------------------------------------
// Navegação lateral
// ---------------------------------------------------------------------------
function paintNav() {
  const nav = document.getElementById('nav');
  const link = v => {
    const active = v.id === app.route.name;
    const badge = v.id === 'inicio' && app.todoCount ? `<span class="nav-count" aria-label="${app.todoCount} coisas para você resolver">${app.todoCount}</span>` : '';
    return `<a href="#/${v.id}" class="nav-link${active ? ' is-active' : ''}"${active ? ' aria-current="page"' : ''}>${icon(v.icon)}<span>${esc(v.title)}</span>${badge}</a>`;
  };
  nav.innerHTML = (MENU[app.user.role] || MENU.owner).map(([label, ids]) => {
    const items = ids.map(id => BY_ID[id]).filter(v => v && allowed(v));
    return items.length ? `<div class="nav-group"><p class="nav-label">${label}</p>${items.map(link).join('')}</div>` : '';
  }).join('') + (allowed(settingsHub) ? `<div class="nav-group">${link(settingsHub)}</div>` : '');
  const u = app.user;
  document.getElementById('userChip').innerHTML = `<span class="avatar" aria-hidden="true">${esc(initials(u.name))}</span><span class="user-meta"><strong>${esc(u.name)}</strong><small>${esc(ROLES[u.role]?.label || u.role)}${u.role === 'manager' && u.canApprove ? ' · aprova' : ''}</small></span>`;
  document.getElementById('envLabel').textContent = app.config.demo ? 'Demonstração' : app.config.backend === 'local' ? 'Servidor da loja' : 'Nuvem · Firebase';
  document.getElementById('demoBar').hidden = !app.config.demo;
  paintTabbar();
}

async function refreshBadges() {
  if (app.user?.role === 'cashier') return;
  try {
    const data = await get('/dashboard');
    app.todoCount = data.todo.length;
    paintNav();
  } catch {}
}

// ---------------------------------------------------------------------------
// Telas ao vivo (js/live.js + server/live.js): quando algo muda no banco, a tela aberta se atualiza
// sozinha, sem recarregar. Cada tela diz de quais mudanças depende (nomes das coleções; em `settings`,
// `settings:<documento>`). Telas de preencher (Taxas, Frete, Campanha do site, Categorias, Minha conta,
// Cadastro em grade) ficam de fora: lá a pessoa está digitando e nada pode mudar debaixo dela.
// ---------------------------------------------------------------------------
const LIVE = {
  inicio: ['publicationQueue', 'campaigns', 'promotions', 'artRequests', 'leads', 'orders', 'settings:workflow'],
  produtos: ['products', 'publicationQueue', 'settings:workflow'],
  fila: ['publicationQueue', 'products', 'campaigns', 'settings:workflow'],
  'planilha-shopee': ['publicationQueue'],
  promocoes: ['promotions', 'publicationQueue', 'artRequests', 'campaigns'],
  pedidos: ['orders'],
  agenda: ['campaigns', 'promotions', 'artRequests'],
  campanhas: ['campaigns', 'promotions', 'artRequests'],
  artes: ['artRequests', 'campaigns', 'promotions'],
  leads: ['leads'],
  equipe: ['users', 'settings:workflow'],
  caixa: ['clubCheckout']
};
const BADGE_KEYS = LIVE.inicio;               // o número do "Início" no menu
const SESSION_KEYS = ['users', 'settings:workflow']; // papel da pessoa e "Cada um faz a sua parte"

let livePending = new Set();
let liveTimer = null;
let lastTyping = 0;
document.addEventListener('input', () => { lastTyping = Date.now(); }, true);
document.addEventListener('keydown', () => { lastTyping = Date.now(); }, true);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && livePending.size) scheduleLive(100);
});

function onLiveChange(keys) {
  keys.forEach(key => livePending.add(key));
  scheduleLive(600); // junta mudanças que chegam quase juntas numa atualização só
}
function scheduleLive(ms) {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(applyLive, ms);
}

// Digitando agora, ou com algo preenchido e ainda não enviado na tela (ex.: cadastro em grade).
const busyMain = () => Date.now() - lastTyping < 2500 || !!document.querySelector('main [data-unsaved]');

// Ficha aberta com campo em uso ou mexido e não salvo. (A ficha é desenhada inteira de uma vez, então o
// valor original continua guardado no próprio campo e dá para comparar.)
function busyDrawer(drawer) {
  const active = document.activeElement;
  if (drawer.contains(active) && active.matches('input, textarea, select, [contenteditable]')) return true;
  return [...drawer.querySelectorAll('input, textarea, select')].some(field => {
    if (field.type === 'checkbox' || field.type === 'radio') return field.checked !== field.defaultChecked;
    if (field.tagName === 'SELECT') return [...field.options].some(option => option.selected !== option.defaultSelected);
    return !['hidden', 'file'].includes(field.type) && field.value !== field.defaultValue;
  });
}

async function applyLive() {
  liveTimer = null;
  if (!app.user || !livePending.size || document.visibilityState === 'hidden') return; // aplica ao voltar
  const view = BY_ID[app.route.name];
  const keys = livePending;
  const wants = (LIVE[view?.id] || []).some(key => keys.has(key));
  if (wants && busyMain()) return scheduleLive(1500); // espera a pessoa parar de digitar
  livePending = new Set();
  try {
    if (SESSION_KEYS.some(key => keys.has(key))) await reloadSession();
    if (wants && app.data !== null) {
      await refresh({ preserveFocus: document.activeElement });
      await refreshDrawer(view);
    }
    if (BADGE_KEYS.some(key => keys.has(key))) {
      if (view?.id === 'inicio' && Array.isArray(app.data?.todo)) { app.todoCount = app.data.todo.length; paintNav(); }
      else await refreshBadges();
    }
  } catch { /* sem rede agora: a próxima mudança tenta de novo */ }
}

// Papel, "pode aprovar" ou "Cada um faz a sua parte" mudaram: atualiza menu e regras da tela.
async function reloadSession() {
  const { user, workflow } = await get('/auth/me');
  app.user = user;
  app.workflow = { split: workflow?.split === true, autopilot: workflow?.autopilot === true };
  paintNav();
  if (!allowed(BY_ID[app.route.name])) navigate('inicio', { replace: true });
}

// Ficha aberta por cima da lista (#/fila/<id> etc.): redesenha com os dados novos no mesmo ponto da
// rolagem — só se a pessoa não estiver preenchendo nada nela e não houver um pop-up por cima.
async function refreshDrawer(view) {
  const drawer = document.getElementById('drawer');
  if (!drawer?.open || !app.route.id || !view?.open || busyDrawer(drawer)) return;
  if (document.getElementById('modal')?.open || document.getElementById('confirm')?.open) return;
  const top = drawer.querySelector('.layer-body')?.scrollTop ?? 0;
  const outer = drawer.scrollTop;
  await keepingFocus(() => view.open(ctx(), app.route.id));
  const body = drawer.querySelector('.layer-body');
  if (body) body.scrollTop = top;
  drawer.scrollTop = outer;
}

// Barra inferior no celular: os atalhos mais usados por cada papel + "Menu" (abre a navegação completa).
const TABS = {
  owner: ['inicio', 'produtos', 'fila', 'agenda'],
  manager: ['inicio', 'produtos', 'fila', 'agenda'],
  marketing: ['inicio', 'artes', 'campanhas', 'agenda'],
  site: ['inicio', 'fila', 'pedidos', 'artes'],
  cashier: ['caixa', 'conta']
};
const SHORT = { inicio: 'Início', produtos: 'Produtos', fila: 'Anúncios', agenda: 'Agenda', artes: 'Artes', campanhas: 'Campanhas', pedidos: 'Pedidos', caixa: 'Caixa', conta: 'Conta' };
function paintTabbar() {
  const ids = (TABS[app.user.role] || TABS.owner).filter(id => BY_ID[id] && allowed(BY_ID[id]));
  document.getElementById('tabbar').innerHTML = ids.map(id => {
    const active = id === app.route.name;
    const badge = id === 'inicio' && app.todoCount ? `<span class="tab-count">${app.todoCount}</span>` : '';
    return `<a href="#/${id}" class="tabbar-item${active ? ' is-active' : ''}"${active ? ' aria-current="page"' : ''}>${icon(BY_ID[id].icon)}<span>${SHORT[id]}</span>${badge}</a>`;
  }).join('') + `<button type="button" class="tabbar-item" data-action="toggle-menu" aria-label="Abrir menu completo">${icon('menu')}<span>Menu</span></button>`;
}

// No celular as tabelas viram cartões: cada célula ganha o título da sua coluna.
function labelTables(root = document) {
  root.querySelectorAll('table.table:not([data-labeled])').forEach(table => {
    const heads = [...table.querySelectorAll('thead th')].map(th => th.textContent.trim());
    table.querySelectorAll('tbody tr').forEach(tr => [...tr.children].forEach((td, i) => { if (heads[i]) td.dataset.label = heads[i]; }));
    table.dataset.labeled = '1';
  });
}
new MutationObserver(() => labelTables()).observe(document.body, { childList: true, subtree: true });

function toggleMenu(open) {
  document.body.classList.toggle('menu-open', open);
  document.getElementById('menuButton').setAttribute('aria-expanded', String(open));
}

// ---------------------------------------------------------------------------
// Eventos (delegação)
// ---------------------------------------------------------------------------
let busy = false;
async function guarded(target, fn) {
  if (busy) return;
  busy = true;
  const buttons = target ? [...target.querySelectorAll('button')] : [];
  buttons.forEach(b => (b.dataset.wasDisabled = b.disabled, b.disabled = true));
  target?.setAttribute('aria-busy', 'true');
  try {
    await fn();
  } catch (error) {
    // Erro em formulário visível aparece no próprio formulário; senão, em aviso flutuante.
    const visible = target?.tagName === 'FORM' && target.isConnected && (!target.closest('dialog') || target.closest('dialog').open);
    if (visible) formError(target, error.message);
    else toast(error.message, 'danger');
  } finally {
    busy = false;
    target?.removeAttribute('aria-busy');
    buttons.forEach(b => { if (b.isConnected) b.disabled = b.dataset.wasDisabled === 'true'; });
  }
}

document.addEventListener('click', event => {
  const el = event.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const action = el.dataset.action;
  if (action === 'close-layer') {
    event.preventDefault();
    const closed = closeTopLayer();
    if (closed === 'drawer' && app.route.id) navigate(app.route.name, { replace: true });
    return;
  }
  if (action === 'reload') return refresh();
  // Sair também desliga os avisos neste aparelho (quem entrar depois não recebe os avisos da pessoa).
  if (action === 'logout') return void disablePush().finally(() => signOut().then(() => location.reload()));
  if (action === 'toggle-menu') return toggleMenu(!document.body.classList.contains('menu-open'));
  if (action === 'update-app') return location.reload();
  if (action === 'text-size') {
    const big = !document.documentElement.classList.contains('big-text');
    try { localStorage.setItem(TEXT_KEY, big ? '1' : '0'); } catch {}
    applyTextSize(big);
    if (app.route.name === 'ajustes') rerender();
    return toast(big ? 'Letra maior ligada.' : 'Letra no tamanho normal.', 'info');
  }
  const view = BY_ID[app.route.name];
  const handler = view.actions?.[action];
  if (!handler) return;
  event.preventDefault();
  guarded(el.closest('dialog'), () => handler(ctx(), el, event));
});

document.addEventListener('submit', event => {
  const form = event.target;
  const name = form.dataset.form;
  if (!name) return;
  event.preventDefault();
  const view = BY_ID[app.route.name];
  const handler = view.forms?.[name];
  if (!handler) return;
  formError(form, '');
  guarded(form, () => handler(ctx(), formData(form), form));
});

document.addEventListener('input', event => {
  const el = event.target.closest('[data-input]');
  if (!el) return;
  BY_ID[app.route.name].inputs?.[el.dataset.input]?.(ctx(), el, event);
});
document.addEventListener('change', event => {
  const el = event.target.closest('[data-change]');
  if (!el) return;
  const handler = BY_ID[app.route.name].changes?.[el.dataset.change];
  if (!handler) return;
  // Mudanças de campo não usam a trava de "ocupado": são instantâneas e não podem ser perdidas.
  Promise.resolve()
    .then(() => handler(ctx(), el, event))
    .catch(error => toast(error.message, 'danger'));
});

// Fechar a gaveta com Esc ou clique fora volta a URL para a lista.
for (const id of ['drawer', 'modal']) {
  const el = document.getElementById(id);
  el.addEventListener('cancel', event => {
    event.preventDefault();
    const closed = closeTopLayer();
    if (closed === 'drawer' && app.route.id) navigate(app.route.name, { replace: true });
  });
  el.addEventListener('click', event => {
    if (event.target !== el) return;
    const rect = el.getBoundingClientRect();
    const outside = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
    if (outside) {
      const closed = closeTopLayer();
      if (closed === 'drawer' && app.route.id) navigate(app.route.name, { replace: true });
    }
  });
}

document.getElementById('menuButton').addEventListener('click', () => toggleMenu(!document.body.classList.contains('menu-open')));
document.getElementById('scrim').addEventListener('click', () => toggleMenu(false));
document.getElementById('nav').addEventListener('click', event => { if (event.target.closest('a')) toggleMenu(false); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') toggleMenu(false);
  // Linhas de tabela clicáveis respondem a Enter/Espaço como botões.
  // (Só a própria linha: Espaço numa caixinha de marcar dentro dela marca a caixinha.)
  const row = event.target.closest?.('tr[data-action][tabindex]');
  if (row && event.target === row && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); row.click(); }
});
window.addEventListener('hashchange', onRoute);

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------
async function showLogin(message) {
  document.getElementById('shell').hidden = true;
  const login = document.getElementById('login');
  login.hidden = false;
  renderLogin(login, { config: app.config, message, onSignedIn: start });
}

// Volta da página da Shopee ou do Mercado Livre (Conexões › Ligar a loja). Quem entrou agora termina a
// ligação; o código sai do endereço na hora e vale uma vez só.
const RETURNS = { '/conexao-shopee': 'shopee', '/conexao-mercado-livre': 'mercadolivre' };
function takeMarketReturn() {
  const id = RETURNS[location.pathname];
  if (!id) return null;
  const q = new URLSearchParams(location.search);
  history.replaceState(null, '', '/#/integracoes');
  return { id, code: q.get('code') || '', shopId: q.get('shop_id') || '', mainAccountId: q.get('main_account_id') || '', state: q.get('state') || '' };
}
async function finishMarketLink({ id, ...params }) {
  const { name, the } = MARKETS[id];
  if (!params.code) return toast(`${name}: a autorização não foi confirmada. Toque em “Ligar a loja” para tentar de novo.`, 'warn');
  toast(`Terminando de ligar ${the}…`, 'info');
  try {
    const { shopName } = await post(`/${id}/link/finish`, params);
    toast(`${name}: loja ligada${shopName ? ` (${shopName})` : ''}.`);
  } catch (error) { toast(error.message, 'danger'); }
  if (app.route.name === 'integracoes') await refresh();
}

let started = false;
async function start() {
  try {
    const { user, workflow } = await get('/auth/me');
    app.user = user;
    app.workflow = { split: workflow?.split === true, autopilot: workflow?.autopilot === true };
  } catch (error) {
    if (error.status === 403) {
      await signOut();
      return showLogin(error.message);
    }
    throw error;
  }
  document.getElementById('login').hidden = true;
  document.getElementById('shell').hidden = false;
  app.data = null;
  app.route = { name: '', id: null };
  const marketReturn = takeMarketReturn();
  await onRoute();
  if (marketReturn) await finishMarketLink(marketReturn);
  refreshBadges();
  if (!started) {
    started = true;
    // As mudanças chegam ao vivo (applyLive); a conferência do número do Início é só uma rede de segurança.
    setInterval(refreshBadges, 600_000);
    startLive(app.config, { onChange: onLiveChange, isActive: () => !!app.user });
    listenForPushClicks(hash => { if (hash && hash !== location.hash) location.hash = hash; });
  }
  if (app.user.role !== 'cashier') refreshPush(app.config);
}

// Versão nova publicada: o app na tela inicial do celular não tem botão de recarregar e fica dias
// aberto. O portal confere a versão a cada 3 min e quando volta para a tela. Se mudou: com o app em
// segundo plano ou nada aberto, recarrega sozinho ao voltar; com algo aberto (formulário, ficha),
// só mostra o aviso "Atualizar agora" — nada do que a pessoa está digitando se perde.
function watchVersion(current) {
  if (!current) return;
  let outdated = false;
  // Também conta como "mexendo": o cadastro em grade aberto (data-unsaved).
  const editing = () => ['drawer', 'modal', 'confirm'].some(id => document.getElementById(id)?.open) || !!document.querySelector('main [data-unsaved]');
  const check = async () => {
    if (!outdated) {
      try {
        const { version } = await fetch('/api/version', { cache: 'no-store' }).then(r => r.json());
        outdated = !!version && version !== current;
      } catch { return; }
    }
    if (!outdated) return;
    if (document.visibilityState === 'hidden') return; // recarrega quando a pessoa voltar
    if (!editing() && returning) return location.reload();
    const showBar = () => { document.getElementById('updateBar').hidden = false; };
    // Ficha ou formulário aberto fica por cima de tudo: o aviso aparece quando ele fechar.
    if (!editing()) return showBar();
    if (waiting) return;
    waiting = setInterval(() => { if (!editing()) { clearInterval(waiting); waiting = null; showBar(); } }, 1000);
  };
  let waiting = null;
  let returning = false;
  setInterval(() => { returning = false; check(); }, 180_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { returning = true; check(); }
  });
  window.addEventListener('online', () => { returning = false; check(); });
}

async function boot() {
  const bootEl = document.getElementById('boot');
  try {
    app.config = await fetch('/api/config', { cache: 'no-store' }).then(r => {
      if (!r.ok) throw new Error('O servidor do portal não respondeu (status ' + r.status + ').');
      return r.json();
    });
    watchVersion(app.config.version);
    await initAuth(app.config, {
      signedOut: message => {
        if (app.user) { app.user = null; showLogin(message || 'Sua sessão terminou. Entre novamente.'); }
      }
    });
    bootEl.hidden = true;
    if (app.config.needsSetup || !storedSession()) return showLogin();
    await start();
  } catch (error) {
    bootEl.innerHTML = `<div class="boot-card">${errorState(error.message)}</div>`;
    bootEl.querySelector('[data-action=reload]')?.addEventListener('click', () => location.reload());
  }
}

boot();
export { authMode };
