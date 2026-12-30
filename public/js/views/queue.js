// Anúncios (fila de publicação): etapas uma embaixo da outra, a que precisa de você primeiro, e a ficha
// completa do item (canais e preços, conteúdo, publicação por canal, histórico).
import { get, post, patch, del } from '../api.js';
import {
  esc, icon, tag, money, num, date, dateTime, relative, pageHead, empty, notice, button, field,
  openDrawer, openModal, closeTopLayer, closeLayers, toast, confirmDialog, statusTag
} from '../ui.js';
import { QUEUE_STAGES, QUEUE_FLOW, PRIORITIES, LISTING_STATUS, DEFAULT_SITE_CATEGORIES, SITE_PETS, SITE_UNITS, SITE_TAGS, MARKETS, canApprove, isOnSale } from '../../shared/domain.js';
import { pricingEditor, pricingSummary, readPricing, pricingInputs, pricingChanges } from './pricing.js';
import { marketCard, canBulkMarket, marketActions, marketInputs, marketForms } from './queue-market.js';
import { uploadFile } from '../upload.js';
import { prepareProductPhoto, photoFile, canUndoCut, rememberOriginal, originalOf, forgetOriginal } from '../photo-studio.js';

const STATUS = [['todo', 'Pendentes'], ['done', 'Publicados'], ['blocked', 'Pausados'], ['archived', 'Guardados']];
const PLACES = ['shopee', 'mercadolivre', 'site']; // ordem das abas; lugar novo entra no fim

// Problema num anúncio que o portal cuida: preço ou estoque recusado, texto que não foi, anúncio parado lá.
const hasProblem = listing => ['syncError', 'contentError', 'statusError'].some(key => listing?.[key]);

const inProgressLabel = n => (n === 1 ? '1 produto a caminho da venda' : `${num(n)} produtos a caminho da venda`);
const listingsOf = item => (item.channels || []).map(c => ({ channel: c, listing: item.listings?.[c.id] || { status: 'idle' } }));

// Etapas em que a próxima ação é de quem está olhando: aparecem primeiro, em destaque.
function yourStages(user) {
  if (user.role === 'site') return ['selected', 'preparing', 'approved'];
  return canApprove(user) ? ['review'] : [];
}

// Como funciona, em quatro passos (a ordem é o próprio fluxo, por isso numerada).
const HOW = [
  ['Escolher', 'O dono escolhe o produto e onde vender, em Produtos.'],
  ['Preparar', 'Fotos e texto do anúncio. Quem faz é a pessoa das vendas na internet ou o próprio dono.'],
  ['Aprovar', 'O dono ou o gerente confere e aprova.'],
  ['Vender', 'Depois de aprovado, “Colocar à venda no site” (e anunciar na Shopee e no Mercado Livre).']
];

// Mandado vender sozinho, mas o agente ficou em dúvida: espera por gente.
const needsPerson = item => !!item.auto && item.stage === 'preparing' && item.agent?.status === 'done' && item.agent.doubts?.length > 0;
// O que ainda está em dúvida (a de peso e medidas sai quando alguém mede).
const openDoubts = a => (a?.doubts || []).filter(d => a.dimsEstimated || !d.startsWith('Peso e medidas'));

// Situação do agente de IA no cartão do anúncio.
function agentTag(item) {
  if (!['selected', 'preparing'].includes(item.stage)) return '';
  const s = item.agent?.status;
  if (s === 'pending' || s === 'running') return tag('IA preparando', 'info');
  if (needsPerson(item)) return tag('Precisa de você', 'warn');
  if (s === 'done') return item.auto ? tag('Indo para a venda', 'info') : tag('IA preparou: conferir', 'ok');
  if (s === 'failed') return tag('IA não conseguiu', 'danger');
  return '';
}

// `pick`: no modo "Marcar vários", o conjunto dos marcados (o cartão vira caixinha em vez de abrir).
function card(item, pick = null, channel = '') {
  const urgent = ['Alta', 'Urgente'].includes(item.priority);
  const failed = listingsOf(item).some(l => l.listing.status === 'failed');
  const first = item.channels?.find(c => c.id === channel) || item.channels?.[0]; // na aba de um lugar, o preço de lá
  const open = pick
    ? `<li><label class="q-card q-pick${pick.has(item.id) ? ' is-picked' : ''}${failed ? ' has-error' : ''}"><input type="checkbox" class="q-check" data-change="pick" value="${esc(item.id)}"${pick.has(item.id) ? ' checked' : ''} aria-label="Marcar ${esc(item.productSnapshot.name)}">`
    : `<li><button class="q-card${failed ? ' has-error' : ''}" data-action="open" data-id="${esc(item.id)}">`;
  return `${open}
    <span class="q-card-top">${urgent ? tag(item.priority, item.priority === 'Urgente' ? 'danger' : 'warn') : ''}${failed ? tag('Não deu certo', 'danger') : ''}${Object.entries(MARKETS).filter(([id]) => hasProblem(item.listings?.[id])).map(([, m]) => tag(`Problema ${m.at}`, 'danger')).join('')}${listingsOf(item).some(l => l.listing.needsUpdate) ? tag('O preço mudou', 'warn') : ''}${agentTag(item)}</span>
    <strong class="q-title">${esc(item.productSnapshot.name)}</strong>
    ${first ? `<span class="q-price"><span class="mono">${money(first.price)}</span>${first.promoPrice ? `<span class="q-promo mono">na promoção ${money(first.promoPrice)}</span>` : ''}</span>` : ''}
    <span class="q-channels" aria-label="Onde vai vender">${listingsOf(item).map(({ channel, listing }) => `<span class="q-chan${listing.status === 'done' ? ' is-done' : ''}">${listing.status === 'done' ? icon('check') : ''}${esc(channel.name)}</span>`).join('')}</span>
    <span class="q-foot">Atualizado ${esc(relative(item.updatedAt))} · código ${esc(item.productSnapshot.sku || '—')}</span>
    ${pick ? '' : `<span class="q-open">Abrir ${icon('arrow')}</span>`}
  ${pick ? '</label>' : '</button>'}</li>`;
}

// Abas por lugar de venda (Todos, Shopee, Mercado Livre, Site) e, dentro de cada uma, a situação:
// o que ainda falta pôr à venda ali fica em Pendentes; publicou naquele lugar, vai para Publicados.
const inPlace = (item, channel) => !channel || (item.channels || []).some(c => c.id === channel);
function inStatus(item, { status, channel }) {
  if (status === 'blocked' || status === 'archived') return item.stage === status;
  if (!QUEUE_FLOW.includes(item.stage)) return false;
  return isOnSale(item, channel) === (status === 'done');
}
const visible = (items, state) => items.filter(i => inPlace(i, state.channel) && inStatus(i, state));
const placesOf = items => {
  const all = [...new Map(items.flatMap(i => i.channels || []).map(c => [c.id, c.name])).entries()];
  const rank = id => (PLACES.includes(id) ? PLACES.indexOf(id) : PLACES.length);
  return all.sort(([a], [b]) => rank(a) - rank(b));
};

// Anúncio no ar que precisa de atenção (preço mudou, o marketplace recusou a mudança ou tirou do ar).
const outdated = (item, channel) => (item.channels || []).some(c => (!channel || c.id === channel) && (item.listings?.[c.id]?.needsUpdate || hasProblem(item.listings?.[c.id])));

// Blocos da tela: em Pendentes, por etapa (a que espera por você vem primeiro); em Publicados, o que
// ainda pede alguma coisa vem antes do que já está resolvido.
function groupsOf(allItems, state, user) {
  const items = visible(allItems, state);
  const prepares = allItems.some(i => i.can?.publish || i.can?.editContent) || user.role === 'site';
  if (state.status === 'todo') {
    const yours = yourStages(user);
    const stages = QUEUE_FLOW.filter(s => s !== 'published');
    const stuck = items.filter(needsPerson);
    const first = stuck.length ? [{ key: 'doubt', title: 'Precisa de você', hint: 'O agente ficou em dúvida e não publicou. Abra, veja o motivo, corrija e coloque à venda.', tone: 'warn', mine: prepares, list: stuck }] : [];
    return [...first, ...[...stages.filter(s => yours.includes(s)), ...stages.filter(s => !yours.includes(s))].map(stage => {
      const list = items.filter(i => !stuck.includes(i)).filter(i => i.stage === stage || (stage === 'approved' && i.stage === 'published'));
      return { key: stage, title: QUEUE_STAGES[stage].label, hint: QUEUE_STAGES[stage].hint, tone: QUEUE_STAGES[stage].tone, mine: yours.includes(stage) && list.length > 0, list };
    })];
  }
  if (state.status === 'done') {
    const fix = items.filter(i => outdated(i, state.channel));
    const rest = items.filter(i => !fix.includes(i));
    const partial = state.channel ? [] : rest.filter(i => listingsOf(i).some(l => l.listing.status !== 'done'));
    return [
      { key: 'fix', title: 'Falta atualizar o anúncio', hint: 'O preço mudou ou deu algum problema. Abra e atualize.', tone: 'warn', mine: prepares, list: fix },
      { key: 'partial', title: 'À venda, mas falta em outro lugar', hint: 'O que falta aparece como pendente na aba daquele lugar.', tone: 'info', list: partial },
      { key: 'sale', title: 'À venda', hint: state.channel ? 'Já está à venda aqui.' : 'Já está à venda em todos os lugares escolhidos.', tone: 'done', list: rest.filter(i => !partial.includes(i)) }
    ].filter(g => g.list.length);
  }
  return items.length ? [{ key: state.status, title: QUEUE_STAGES[state.status].label, hint: QUEUE_STAGES[state.status].hint, tone: QUEUE_STAGES[state.status].tone, list: items }] : [];
}

function placeTabs(allItems, state) {
  const places = placesOf(allItems);
  if (state.channel && !places.some(([id]) => id === state.channel)) state.channel = '';
  const count = channel => visible(allItems, { status: state.status, channel }).length;
  const tabs = places.length < 2 ? '' : `<div class="tabs q-places" role="tablist" aria-label="Lugar de venda">${[['', 'Todos'], ...places].map(([id, name]) => {
    const on = state.channel === id;
    return `<button role="tab" class="tab${on ? ' is-active' : ''}" aria-selected="${on}" data-action="q-place" data-place="${esc(id)}">${esc(name)} <span class="mono">${num(count(id))}</span></button>`;
  }).join('')}</div>`;
  const status = STATUS.map(([key, label]) => [key, label, visible(allItems, { status: key, channel: state.channel }).length])
    .filter(([key, , n]) => ['todo', 'done'].includes(key) || n || state.status === key);
  return `${tabs}<div class="q-filters" role="group" aria-label="Situação">
    <div class="chips">${status.map(([key, label, n]) => `<label class="chip"><input type="radio" name="qStatus" value="${key}" data-change="q-status"${state.status === key ? ' checked' : ''}><span>${label}<b class="chip-n mono">${num(n)}</b></span></label>`).join('')}</div>
  </div>`;
}

// Barra do modo "Marcar vários": quantos estão marcados e o que dá para fazer com eles.
// `can`: o que quem está olhando consegue fazer com os marcados (calculado na tela).
function pickBar(n, can = {}) {
  return `<div class="pick-bar" role="region" aria-label="O que fazer com os marcados">
    <strong id="pickCount">${n === 1 ? '1 marcado' : `${num(n)} marcados`}</strong>
    <div class="pick-actions">
      ${can.variations ? button('Conferir variações', { action: 'bulk-variations', icon: 'sync', variant: 'small', disabled: !n }) : ''}
      ${can.agent ? button('Preparar com IA', { action: 'bulk-agent', icon: 'image', variant: 'small', disabled: !n }) : ''}
      ${can.send ? button('Conferir e mandar para aprovação', { action: 'bulk-review', icon: 'check', variant: 'primary small', disabled: !n, data: { mode: 'send' } }) : ''}
      ${can.approve ? button('Conferir e aprovar', { action: 'bulk-review', icon: 'check', variant: 'primary small', disabled: !n, data: { mode: 'approve' } }) : ''}
      ${Object.entries(MARKETS).map(([id, m]) => (can[id] ? button(`Colocar à venda ${m.at}`, { action: 'bulk-market', icon: 'send', variant: 'primary small', disabled: !n, data: { market: id } }) : '')).join('')}
    </div>
  </div>`;
}
function refreshPickBar(ctx) {
  const n = ctx.state.picked?.size || 0;
  const count = document.getElementById('pickCount');
  if (count) count.textContent = n === 1 ? '1 marcado' : `${num(n)} marcados`;
  document.querySelectorAll('.pick-bar [data-action]').forEach(b => { b.disabled = !n; });
}
function stopPicking(ctx) { ctx.state.picking = false; ctx.state.picked = new Set(); }

const view = {
  id: 'fila',
  title: 'Anúncios',
  icon: 'queue',

  async load({ route, state }) {
    // Só quando o link muda: a tela se atualiza sozinha e não pode tirar a pessoa da aba em que ela está.
    if (route.query?.etapa !== state.etapa) {
      state.etapa = route.query?.etapa;
      if (state.etapa) {
        state.channel = '';
        state.focus = state.etapa;
        state.status = { published: 'done', blocked: 'blocked', archived: 'archived' }[state.etapa] || 'todo';
      }
    }
    state.status ??= 'todo';
    state.channel ??= '';
    // Versão leve (só o que os cartões usam): a ficha busca o anúncio inteiro ao abrir.
    return get('/queue', { lite: 1 });
  },

  render({ user, state, data }) {
    const allItems = data.items;
    const tabs = placeTabs(allItems, state);
    const groups = groupsOf(allItems, state, user);
    const placeName = placesOf(allItems).find(([id]) => id === state.channel)?.[1] || '';
    const lead = {
      owner: 'Aqui estão os produtos que você escolheu para vender na internet. Nada vai para a venda sem a sua aprovação.',
      manager: 'Acompanhe os produtos que estão sendo preparados para vender na internet.',
      site: 'Prepare as fotos e o texto, mande para aprovação e, depois de aprovado, coloque à venda.',
      marketing: 'Veja quais produtos vão entrar à venda, para planejar as artes.'
    }[user.role];
    // "Marcar vários": aparece para quem pode mandar ao agente ou trocar variação.
    const bulkCan = {
      variations: allItems.some(i => i.can?.changeSellAs),
      agent: allItems.some(i => i.can?.runAgent),
      send: allItems.some(i => i.can?.editContent),
      approve: canApprove(user) && allItems.some(i => i.stage === 'review'),
      ...Object.fromEntries(Object.keys(MARKETS).map(id => [id, allItems.some(i => canBulkMarket(id, i))]))
    };
    const canBulk = Object.values(bulkCan).some(Boolean);
    if (!canBulk) state.picking = false;
    state.picked ??= new Set();
    const pick = state.picking ? state.picked : null;
    const bulkToggle = canBulk ? `<div class="pick-toggle">${button(state.picking ? 'Parar de marcar' : 'Marcar vários', { action: 'pick-toggle', icon: state.picking ? 'close' : 'check', variant: state.picking ? 'ghost small' : 'small' })}${state.picking ? '<span class="hint">Toque nos anúncios para marcar. Depois use os botões da barra de baixo.</span>' : ''}</div>` : '';

    let content;
    if (!allItems.length) {
      content = `<section class="panel">${empty({
        title: 'Nenhum produto escolhido ainda',
        text: user.role === 'owner' ? 'Em Produtos, toque em “Colocar à venda” e escolha onde vender.' : 'Quando o dono escolher produtos para vender, eles aparecem aqui.',
        action: user.role === 'owner' ? `<a class="btn primary" href="#/produtos">${icon('box')}<span>Escolher produtos</span></a>` : '',
        ic: 'queue'
      })}</section>`;
    } else if (!groups.some(g => g.list.length)) {
      content = `<section class="panel">${empty({
        title: { todo: `Nada pendente${placeName ? `: ${esc(placeName)}` : ''}`, done: `Nada à venda ainda${placeName ? `: ${esc(placeName)}` : ''}`, blocked: 'Nenhum produto pausado', archived: 'Nenhum produto guardado' }[state.status],
        text: state.status === 'todo' ? 'O que já está à venda fica em “Publicados”.' : state.status === 'done' ? 'Assim que um produto for colocado à venda, ele aparece aqui.' : '',
        ic: state.status === 'todo' ? 'check' : 'queue'
      })}</section>`;
    } else {
      content = `<div class="board" aria-label="Anúncios">${groups.map(g => `<section class="board-col${state.focus === g.key ? ' is-focus' : ''}${g.mine ? ' is-yours' : ''}${g.list.length ? '' : ' is-empty'}" aria-labelledby="col-${g.key}">
          <header class="board-head tone-${g.tone}">
            <h2 id="col-${g.key}">${esc(g.title)} <span class="board-count">${num(g.list.length)}</span></h2>
            ${g.mine ? '<span class="yours-pill">Precisa de você</span>' : ''}
            ${pick && g.list.length ? button(g.list.every(i => pick.has(i.id)) ? 'Desmarcar todos' : 'Marcar todos', { action: 'pick-stage', variant: 'ghost small', data: { stage: g.key } }) : ''}
            <p class="board-hint">${esc(g.hint)}</p>
          </header>
          ${g.list.length ? `<ul class="board-list">${g.list.map(i => card(i, pick, state.channel)).join('')}</ul>` : ''}
        </section>`).join('')}</div>`;
    }
    const how = `<ol class="how" aria-label="Como funciona">${HOW.map(([title, text]) => `<li><strong>${esc(title)}</strong><span>${esc(text)}</span></li>`).join('')}</ol>`;
    // Shopee sem a loja ligada: atalho para a planilha, com quantos já dá para baixar.
    const sheet = allItems.filter(i => i.can?.sheet);
    const sheetReady = sheet.filter(i => ['approved', 'published'].includes(i.stage) && !i.listings?.shopee?.sheetAt).length;
    const actions = sheet.length ? `<a class="btn" href="#/planilha-shopee">${icon('download')}<span>Planilha da Shopee${sheetReady ? ` (${num(sheetReady)})` : ''}</span></a>` : '';
    return `${pageHead({ eyebrow: inProgressLabel(visible(allItems, { status: 'todo', channel: '' }).length), title: 'Anúncios', lead, actions })}
      ${how}${tabs}${bulkToggle}${content}${pick ? pickBar(pick.size, bulkCan) : ''}`;
  },

  async open(ctx, id) {
    // Tudo ao mesmo tempo (antes eram duas rodadas): o cartão da lista já diz o produto e as permissões.
    const listed = ctx.data?.items?.find(i => i.id === id);
    const productFor = item => (item.can?.editPricing || item.can?.changeSellAs ? get(`/products/${encodeURIComponent(item.productId)}`).then(r => r.product).catch(() => null) : null);
    const [{ item }, { entries }, campaigns, channels, early, categories] = await Promise.all([
      get(`/queue/${encodeURIComponent(id)}`),
      get('/audit', { entity: 'queue', entityId: id, limit: 50 }).catch(() => ({ entries: [] })),
      ctx.lookup('campaigns').catch(() => []), ctx.lookup('channels'),
      listed ? productFor(listed) : null,
      ctx.lookup('categories').catch(() => null)
    ]);
    ctx.state.current = item;
    // Produto do UniPlus (com as embalagens) só para quem pode mudar o preço / a forma de venda.
    const product = listed ? early : await productFor(item);
    if (categories?.length) siteCategories = categories;
    openDrawer({
      eyebrow: `${statusTag(QUEUE_STAGES, item.stage)}`,
      title: item.productSnapshot.name,
      body: renderItem(ctx, item, entries, campaigns, channels, product),
      footer: renderFooter(item)
    });
  },

  changes: {
    ...pricingChanges,
    // Lista de variações: destaca o que mudou e conta, para lembrar de salvar.
    'var-pick'(ctx, el) {
      el.closest('.var-row')?.classList.toggle('is-changed', el.value !== el.dataset.current);
      const n = [...document.querySelectorAll('select[data-var]')].filter(s => s.value !== s.dataset.current).length;
      const out = document.getElementById('varCount');
      if (out) out.textContent = n ? `${n} troca${n > 1 ? 's' : ''} para salvar` : 'Nenhuma troca ainda';
    },
    async 'rev-upload'(ctx, el) {
      const files = [...el.files];
      el.value = '';
      await addPhotos(files, rowPhotos(el.closest('.rev-row')));
    },
    'q-status'(ctx, el) {
      ctx.state.status = el.value;
      ctx.state.focus = null;
      ctx.rerender();
    },
    'rev-pick'(ctx, el) {
      el.closest('.rev-row')?.classList.toggle('is-off', !el.checked);
      reviewCount();
    },
    pick(ctx, el) {
      if (el.checked) ctx.state.picked.add(el.value); else ctx.state.picked.delete(el.value);
      el.closest('.q-pick')?.classList.toggle('is-picked', el.checked);
      refreshPickBar(ctx);
    },
    // Fotos escolhidas no computador: passam pelo estúdio, sobem e já entram na lista (salvar grava no anúncio).
    async 'upload-photos'(ctx, el) {
      const files = [...el.files];
      el.value = '';
      await addPhotos(files);
    }
  },

  inputs: {
    ...pricingInputs,
    ...marketInputs,
    counter(ctx, el) {
      const out = el.closest('.field').querySelector('.counter');
      if (out) out.textContent = `${el.value.length}/${el.maxLength}`;
    },
    mediaSearch(ctx, el) {
      clearTimeout(mediaTimer);
      mediaTimer = setTimeout(() => loadMedia(el.value), 250);
    }
  },

  actions: {
    ...marketActions({ afterChange, stopPicking }),
    'q-place'(ctx, el) { ctx.state.channel = el.dataset.place; ctx.state.focus = null; ctx.rerender(); },

    'pick-toggle'(ctx) {
      const on = !ctx.state.picking;
      stopPicking(ctx);
      ctx.state.picking = on;
      ctx.rerender();
    },
    'pick-stage'(ctx, el) {
      const ids = (groupsOf(ctx.data.items, ctx.state, ctx.user).find(g => g.key === el.dataset.stage)?.list || []).map(i => i.id);
      const all = ids.every(id => ctx.state.picked.has(id));
      ids.forEach(id => (all ? ctx.state.picked.delete(id) : ctx.state.picked.add(id)));
      ctx.rerender();
    },
    async 'bulk-agent'(ctx) {
      const ids = [...ctx.state.picked];
      const ok = await confirmDialog({
        title: 'Preparar com IA?',
        text: `O agente vai preparar fotos e texto de <strong>${num(ids.length)} anúncio(s)</strong>. Os que já passaram da etapa de preparo ficam de fora. Leva uns 2 minutos por produto; você recebe um aviso quando ficarem prontos.`,
        confirmLabel: 'Preparar com IA'
      });
      if (ok === null) return;
      const r = await post('/queue/bulk-agent', { ids });
      toast(r.queued ? `${r.queued} foram para o agente de IA.${r.skipped.length ? ` ${r.skipped.length} ficaram de fora (já preparados ou passaram da etapa).` : ''}` : 'Nenhum dos marcados pode ir para o agente agora (já passaram da etapa de preparo ou já estão com ele).');
      stopPicking(ctx);
      ctx.invalidate();
      await ctx.refresh();
    },
    async 'bulk-variations'(ctx, el) {
      el.disabled = true;
      const label = el.querySelector('span')?.textContent;
      if (el.querySelector('span')) el.querySelector('span').textContent = 'Buscando as variações…';
      let rows, without;
      try { ({ rows, without } = await post('/queue/variations', { ids: [...ctx.state.picked] })); }
      finally { el.disabled = false; if (el.querySelector('span')) el.querySelector('span').textContent = label; }
      if (!rows.length) { toast('Nenhum dos marcados tem variação no UniPlus (caixa, saco…).'); return; }
      const prepare = ctx.data.items.some(i => ctx.state.picked.has(i.id) && i.can?.runAgent);
      const saveLabel = prepare ? 'Salvar e preparar com IA' : 'Salvar trocas';
      openModal({
        title: 'Conferir variações',
        size: 'wide',
        body: `<div class="var-top"><strong id="varCount">Nenhuma troca ainda</strong>${button(saveLabel, { action: 'bulk-sell-save', icon: 'check', variant: 'primary small' })}</div>
          <p class="hint">Escolha como cada produto é vendido. Ao trocar, o preço de cada lugar vira o da loja para a variação escolhida, e o dono recebe um aviso.${without ? ` ${without} dos marcados não têm variação e não aparecem aqui.` : ''}</p>
          <ul class="var-list">${rows.map(r => `<li class="var-row">
            <div class="var-name"><strong>${esc(r.name)}</strong>${statusTag(QUEUE_STAGES, r.stage)}${r.blocked ? `<small class="danger-text">${esc(r.blocked)}: não dá para trocar</small>` : ''}</div>
            <div class="select-inline"><select data-var="${esc(r.id)}" data-current="${esc(r.current)}" data-change="var-pick" aria-label="Variação de ${esc(r.name)}"${r.blocked ? ' disabled' : ''}>
              ${r.options.map(o => `<option value="${esc(o.value)}"${o.value === r.current ? ' selected' : ''}>${esc(o.label)} · ${money(o.price)}</option>`).join('')}
            </select></div>
          </li>`).join('')}</ul>
          ${prepare ? `<p class="hint var-prepare">Ao salvar, <strong>todos os marcados</strong> que estão em Escolhido ou Preparando vão para a IA preparar, mesmo os que não mudaram. Os que a IA já preparou só voltam para ela se a variação mudar.</p>` : ''}`,
        footer: `<button type="button" class="btn ghost" data-action="close-layer">Cancelar</button>${button(saveLabel, { action: 'bulk-sell-save', icon: 'check', variant: 'primary' })}`
      });
    },
    async 'bulk-review'(ctx, el) {
      const mode = el.dataset.mode;
      el.disabled = true;
      const span = el.querySelector('span');
      const label = span?.textContent;
      if (span) span.textContent = 'Buscando…';
      let rows;
      try { ({ rows } = await post('/queue/review-list', { ids: [...ctx.state.picked] })); }
      finally { el.disabled = false; if (span) span.textContent = label; }
      rows = rows.filter(r => (mode === 'approve' ? r.canApprove : r.canSend));
      if (!rows.length) {
        toast(mode === 'approve' ? 'Nenhum dos marcados está esperando aprovação.' : 'Nenhum dos marcados está em Escolhido ou Preparando.');
        return;
      }
      const intro = mode === 'approve'
        ? 'Confira as fotos e o nome. Os marcados são aprovados e <strong>já entram à venda no site</strong>. Para pedir correção de um, abra a ficha.'
        : 'Tire a foto que a IA errou (no ✕), corrija o nome se precisar e mande. Para mudar descrição, medidas e o resto, abra a ficha. Os que ainda têm algo faltando ficam desmarcados.';
      openModal({
        title: mode === 'approve' ? 'Conferir e aprovar' : 'Conferir e mandar para aprovação',
        size: 'wide',
        body: `<div class="var-top"><strong id="revCount"></strong>${button('Salvar', { action: 'bulk-review-save', icon: 'check', variant: 'primary small', data: { mode } })}</div>
          <p class="hint">${intro}</p>
          ${mode === 'send' ? '<label class="check photo-studio"><input type="checkbox" id="revStudio" checked><span>Fotos novas: tirar o fundo e deixar no padrão do site. Para colar: clique no anúncio e aperte Ctrl+V, ou use “Colar imagem”.</span></label>' : ''}
          <ul class="rev-list" data-mode="${esc(mode)}">${rows.map(r => reviewRow(r, mode)).join('')}</ul>`,
        footer: `<button type="button" class="btn ghost" data-action="close-layer">Cancelar</button>${button('Salvar', { action: 'bulk-review-save', icon: 'check', variant: 'primary', data: { mode } })}`
      });
      reviewCount();
    },
    'rev-photo-remove'(ctx, el) {
      const row = el.closest('.rev-row');
      el.closest('.rev-photo').remove();
      const list = row.querySelector('.rev-photos');
      if (!list.querySelector('.rev-photo')) {
        list.innerHTML = '<li class="rev-nophoto">Sem foto: cole ou envie uma aqui embaixo</li>';
        if (!row.querySelector('.rev-missing')) row.dataset.onlyPhoto = '1';
        const box = row.querySelector('input[data-change="rev-pick"]');
        box.checked = false;
        row.classList.add('is-off');
        reviewCount();
      }
    },
    'rev-photo-first'(ctx, el) {
      const li = el.closest('.rev-photo');
      li.parentElement.prepend(li);
    },
    async 'rev-paste'(ctx, el) {
      const row = el.closest('.rev-row');
      let items;
      try {
        items = await navigator.clipboard.read();
      } catch {
        toast('Não deu para ler a imagem copiada. Clique no anúncio e aperte Ctrl+V.', 'warn');
        return;
      }
      const files = [];
      for (const item of items) {
        const type = item.types.find(t => t.startsWith('image/'));
        if (type) files.push(new File([await item.getType(type)], `colada.${type.split('/')[1] || 'png'}`, { type }));
      }
      if (!files.length) return toast('Nenhuma imagem copiada. Clique na imagem com o botão direito → “Copiar imagem” e tente de novo.', 'warn');
      await addPhotos(files, rowPhotos(row));
    },
    'rev-open'(ctx, el) {
      closeTopLayer();
      stopPicking(ctx);
      ctx.navigate(`fila/${el.dataset.id}`);
    },
    async 'rev-agent'(ctx, el) {
      const row = el.closest('.rev-row');
      el.disabled = true;
      await post(`/queue/${encodeURIComponent(el.dataset.id)}/agent`);
      const box = row.querySelector('input[data-change="rev-pick"]');
      box.checked = false;
      box.disabled = true;
      row.classList.add('is-off');
      row.querySelector('.rev-head').insertAdjacentHTML('beforeend', tag('Voltou para a IA', 'info'));
      el.remove();
      reviewCount();
      toast('Voltou para a IA preparar de novo. Você recebe um aviso quando ficar pronto.', 'info');
    },
    async 'bulk-review-save'(ctx, el) {
      const mode = el.dataset.mode;
      const rows = [...document.querySelectorAll('.rev-row')];
      const buttons = document.querySelectorAll('[data-action="bulk-review-save"]');
      buttons.forEach(b => { b.disabled = true; });
      try {
        if (mode === 'approve') {
          const ids = rows.filter(r => r.querySelector('input[data-change="rev-pick"]:checked')).map(r => r.dataset.rev);
          if (!ids.length) { closeTopLayer(); return; }
          const { results } = await post('/queue/bulk-approve', { ids });
          const ok = results.filter(x => x.ok);
          const fail = results.filter(x => !x.ok);
          const onSite = ok.filter(x => x.onSite).length;
          toast([
            ok.length ? `${ok.length} aprovado(s)${onSite ? `, ${onSite} já no site` : ''}.` : '',
            fail.length ? `${fail.length} não deu: ${fail[0].name}: ${fail[0].error}` : ''
          ].filter(Boolean).join(' '), fail.length ? 'warn' : 'ok');
        } else {
          const items = rows.map(r => {
            const entry = { id: r.dataset.rev, send: !!r.querySelector('input[data-change="rev-pick"]:checked') };
            const title = r.querySelector('.rev-title input');
            if (title && title.value.trim() !== r.dataset.title) entry.title = title.value.trim();
            const before = JSON.parse(r.dataset.refs || '[]');
            const now = [...r.querySelectorAll('.rev-photo')].map(p => p.dataset.ref);
            if (r.querySelector('.rev-photos') && now.join('|') !== before.join('|') && title) entry.imageRefs = now;
            return entry;
          }).filter(e => e.send || e.title !== undefined || e.imageRefs);
          if (!items.length) { closeTopLayer(); return; }
          const { results } = await post('/queue/bulk-send', { items });
          const sent = results.filter(x => x.ok && x.stage === 'review').length;
          const saved = results.filter(x => x.ok && x.stage !== 'review').length;
          const fail = results.filter(x => !x.ok);
          toast([
            sent ? `${sent} mandado(s) para aprovação.` : '',
            saved ? `${saved} salvo(s) sem mandar.` : '',
            fail.length ? `${fail.length} não deu: ${fail[0].name}: ${fail[0].error}` : ''
          ].filter(Boolean).join(' '), fail.length ? 'warn' : 'ok');
        }
      } finally {
        buttons.forEach(b => { b.disabled = false; });
      }
      closeTopLayer();
      stopPicking(ctx);
      ctx.invalidate();
      await ctx.refresh();
      ctx.refreshBadges();
    },
    async 'bulk-sell-save'(ctx) {
      const selects = [...document.querySelectorAll('select[data-var]')].filter(s => !s.disabled);
      const changes = selects.filter(s => s.value !== s.dataset.current).map(s => ({ id: s.dataset.var, packageId: s.value }));
      const ids = [...ctx.state.picked];
      const prepare = ctx.data.items.some(i => ctx.state.picked.has(i.id) && i.can?.runAgent);
      if (!changes.length && !prepare) { closeTopLayer(); toast('Nenhuma variação mudou.'); return; }
      const r = await post('/queue/bulk-sell-as', { changes, prepare, ids });
      const ok = r.results.filter(x => x.ok).length;
      const fail = r.results.filter(x => !x.ok);
      closeTopLayer();
      toast([
        changes.length ? `${ok} variação(ões) trocada(s).` : '',
        fail.length ? `${fail.length} não deu: ${fail[0].error}` : '',
        r.agent?.queued ? `${r.agent.queued} foram para o agente de IA.` : ''
      ].filter(Boolean).join(' '));
      stopPicking(ctx);
      ctx.invalidate();
      await ctx.refresh();
    },
    open(ctx, el) { ctx.navigate(`fila/${el.dataset.id}`); },

    async transition(ctx, el) {
      const item = ctx.state.current;
      const { to, requires, label } = el.dataset;
      const note = await confirmDialog({
        title: label,
        text: `${esc(item.productSnapshot.name)} vai para <strong>${esc(QUEUE_STAGES[to].label)}</strong>.${to === 'approved' && (item.channels || []).some(c => c.integration === 'site' && item.listings?.[c.id]?.status !== 'done') ? ' E já entra à venda no site.' : ''}`,
        confirmLabel: label,
        tone: to === 'blocked' || to === 'archived' ? 'danger' : 'primary',
        noteLabel: requires === 'note' ? 'Explique o motivo (a equipe vai ler)' : 'Recado (se quiser)',
        noteRequired: requires === 'note'
      });
      if (note === null) return;
      await post(`/queue/${item.id}/transition`, { to, note });
      toast(`${item.productSnapshot.name}: ${QUEUE_STAGES[to].label}.`);
      await afterChange(ctx, item.id);
    },

    async 'change-sell-as'(ctx) {
      const item = ctx.state.current;
      const select = document.getElementById('sellAsPick');
      const option = select.selectedOptions[0];
      const ok = await confirmDialog({
        title: 'Trocar a variação?',
        text: `${esc(item.productSnapshot.name)} vai ser vendido como <strong>${esc(option.textContent)}</strong>. O preço de cada lugar vira o preço da loja dessa variação, e o dono é avisado.${['approved', 'published'].includes(item.stage) ? ' <strong>Ele já está à venda:</strong> o preço no site muda na hora. Na Shopee e no Mercado Livre muda sozinho se o portal cuida do anúncio; senão, fica marcado para atualizar.' : ''}`,
        confirmLabel: 'Trocar variação'
      });
      if (ok === null) return;
      await post(`/queue/${item.id}/sell-as`, { packageId: select.value });
      toast('Variação trocada. O dono foi avisado.');
      await afterChange(ctx, item.id);
    },

    async 'agent-run'(ctx) {
      const item = ctx.state.current;
      await post(`/queue/${item.id}/agent`);
      toast('O agente de IA começou a preparar. Você recebe um aviso quando ficar pronto.');
      await afterChange(ctx, item.id);
    },

    async 'publish-site'(ctx) {
      const item = ctx.state.current;
      const channel = item.channels.find(c => c.integration === 'site');
      const ok = await confirmDialog({
        title: 'Colocar à venda no site?',
        text: `O produto vai aparecer no site por ${money(channel.price)}${channel.promoPrice ? ` (na promoção, ${money(channel.promoPrice)} de ${date(item.promoStart)} a ${date(item.promoEnd)})` : ''}. O estoque e o preço continuam se atualizando sozinhos.`,
        confirmLabel: 'Colocar à venda no site'
      });
      if (ok === null) return;
      await post(`/queue/${item.id}/site`);
      toast('Produto à venda no site.');
      await afterChange(ctx, item.id);
    },

    async 'remove-listing'(ctx, el) {
      const item = ctx.state.current;
      const channel = item.channels.find(c => c.id === el.dataset.channel);
      const market = item.listings?.[channel.id]?.auto ? MARKETS[channel.id] : null;
      const site = channel.integration === 'site';
      const ok = await confirmDialog({
        title: site ? 'Tirar do site?' : market ? `Tirar ${market.of}?` : `Desmarcar o anúncio em ${channel.name}?`,
        text: site ? 'O produto sai do site na hora. Dá para colocar de novo depois.' : market ? `O anúncio fica pausado ${market.at}: ninguém mais compra por lá. Dá para colocar de novo depois, sem perder as avaliações.` : `${esc(channel.name)} volta para “Falta colocar à venda”. Se precisar, pause também o anúncio lá em ${esc(channel.name)}.`,
        confirmLabel: site ? 'Tirar do site' : market ? `Tirar ${market.of}` : 'Desmarcar',
        tone: 'danger'
      });
      if (ok === null) return;
      const { item: after } = await del(`/queue/${item.id}/listings/${channel.id}`);
      if (after?.warning) toast(after.warning, 'warn');
      else toast(site ? 'Produto tirado do site.' : market ? `Produto tirado ${market.of}.` : `Anúncio em ${channel.name} desmarcado.`);
      await afterChange(ctx, item.id);
    },

    // Marketplace: a pessoa anunciou no painel do canal e registra aqui o link.
    'record-listing'(ctx, el) {
      const item = ctx.state.current;
      const channel = item.channels.find(c => c.id === el.dataset.channel);
      const listing = item.listings?.[channel.id] || {};
      const adopts = !!MARKETS[channel.id] && item.can[channel.id] && !listing.auto;
      openModal({
        title: `${listing.status === 'done' ? 'Atualizar anúncio' : 'Anúncio feito'} em ${channel.name}`,
        body: `<form data-form="recordListing" id="listingForm" class="form-grid" data-channel="${esc(channel.id)}">
          <div class="full callout-plain">
            <p><strong>${adopts ? 'O portal vai pôr estes valores no anúncio:' : 'Anuncie com estes valores:'}</strong></p>
            <p class="mono">Preço ${money(channel.price)}${channel.promoPrice ? ` · na promoção ${money(channel.promoPrice)} de ${date(item.promoStart)} a ${date(item.promoEnd)}` : ''}</p>
            <p class="hint">${adopts ? `Com o link salvo, o preço e o estoque ${MARKETS[channel.id].at} passam a mudar sozinhos. Anúncio com variações dentro dele continua à mão.` : 'O título, a descrição e as fotos estão em “Texto e fotos do anúncio”, nesta mesma tela.'}</p>
          </div>
          ${field('url', 'Link do anúncio', { type: 'url', full: true, placeholder: 'https://…', value: listing.url || '', hint: 'Copie o endereço da página do anúncio e cole aqui.' })}
          ${field('externalId', 'Número do anúncio (se não tiver o link)', { full: true, max: 120, value: listing.externalId || '' })}
          ${field('note', 'Recado (se quiser)', { full: true, max: 500 })}
          <div class="form-error full"></div>
        </form>`,
        footer: `<button type="button" class="btn ghost" data-action="close-layer">Cancelar</button><button type="submit" class="btn primary" form="listingForm">Salvar anúncio</button>`
      });
    },

    'pick-media'(ctx) {
      openModal({
        title: 'Escolher foto do computador da loja',
        size: 'wide',
        body: `<label class="search">${icon('search')}<span class="sr-only">Buscar foto</span><input type="search" data-input="mediaSearch" placeholder="Nome do arquivo" autocomplete="off"></label><div id="mediaList" class="media-list" aria-live="polite">Carregando…</div>`
      });
      loadMedia('');
    },
    'add-media'(ctx, el) {
      addPhoto(el.dataset.ref);
      closeTopLayer();
      toast('Foto colocada. Toque em “Salvar texto e fotos” para guardar.', 'info');
    },
    // Botão "Colar imagem" (celular e quem não usa Ctrl+V). O navegador pede permissão na primeira vez.
    async 'paste-photo'() {
      let items;
      try {
        items = await navigator.clipboard.read();
      } catch {
        toast('Não deu para ler a área de transferência. Copie a imagem e aperte Ctrl+V nesta tela.', 'warn');
        return;
      }
      const files = [];
      for (const item of items) {
        const type = item.types.find(t => t.startsWith('image/'));
        if (type) files.push(new File([await item.getType(type)], `colada.${type.split('/')[1] || 'png'}`, { type }));
      }
      if (!files.length) return toast('Nenhuma imagem copiada. Clique na imagem com o botão direito → “Copiar imagem” e tente de novo.', 'warn');
      await addPhotos(files);
    },
    'photo-first'(ctx, el) {
      const li = el.closest('[data-photo]');
      li.parentElement.prepend(li);
    },
    'photo-remove'(ctx, el) {
      el.closest('[data-photo]').remove();
    },
    // Recorte ruim: refaz a foto inteira (com o fundo original, ainda no quadrado padrão) no mesmo lugar.
    async 'photo-whole'(ctx, el) {
      const li = el.closest('[data-photo]');
      const ref = li?.querySelector('input[name="imageRefs"]')?.value;
      const file = ref && originalOf(ref);
      if (!file) return;
      el.disabled = true;
      el.textContent = 'Refazendo…';
      try {
        const { blob } = await prepareProductPhoto(file, { removeBackground: false });
        const { ref: whole } = await uploadFile(photoFile(blob, file), 'product', { prepared: true });
        forgetOriginal(ref);
        li.outerHTML = photoItem(whole);
        toast('Pronto: a foto voltou inteira. Toque em “Salvar texto e fotos” para guardar.', 'info');
      } catch (error) {
        el.disabled = false;
        el.textContent = 'Desfazer recorte';
        throw error;
      }
    }
  },

  forms: {
    ...marketForms({ afterChange }),
    async pricing(ctx, data, form) {
      const item = ctx.state.current;
      await patch(`/queue/${item.id}/pricing`, { ...data, ...readPricing(form) });
      toast('Preços salvos.');
      await afterChange(ctx, item.id);
    },
    async recordListing(ctx, data, form) {
      const item = ctx.state.current;
      const { item: saved } = await post(`/queue/${item.id}/listings/${form.dataset.channel}`, data);
      closeTopLayer();
      const auto = saved.listings[form.dataset.channel]?.auto;
      if (item.can[form.dataset.channel]) {
        toast(auto ? 'Anúncio salvo. O portal passa a cuidar do preço e do estoque.' : 'Anúncio salvo, mas continua à mão: não achei o número dele no link, ou ele tem variações.', auto ? undefined : 'warn');
      } else toast('Anúncio salvo. Ele fica em “Publicados”.');
      await afterChange(ctx, item.id);
    },
    async content(ctx, data) {
      const item = ctx.state.current;
      data.imageRefs = [].concat(data.imageRefs || []).filter(Boolean);
      await patch(`/queue/${item.id}/content`, data);
      toast('Texto e fotos salvos.');
      await afterChange(ctx, item.id);
    }
  }
};
export default view;

// Foto enviada para a nuvem tem URL (mostra a miniatura); foto em media/ mostra o nome do arquivo.
// Categorias do site editáveis (Ajustes › Categorias do site); carregadas ao abrir o anúncio.
let siteCategories = DEFAULT_SITE_CATEGORIES;
const categoryName = id => siteCategories.find(c => c.id === id)?.name || '';

function photoItem(ref, { readonly = false } = {}) {
  const remote = /^https:\/\//.test(ref);
  const name = ref.split('/').pop();
  return `<li class="photo" data-photo>
    ${readonly ? '' : `<input type="hidden" name="imageRefs" value="${esc(ref)}">`}
    <div class="photo-box">
      ${remote ? `<img src="${esc(ref)}" alt="" loading="lazy">` : `<span class="photo-file">${icon('image')}<span class="mono">${esc(name)}</span></span>`}
      ${readonly ? '' : `<span class="photo-actions">
        <button type="button" class="btn-icon" data-action="photo-first" aria-label="Usar como foto principal" title="Usar como principal">${icon('arrow')}</button>
        <button type="button" class="btn-icon" data-action="photo-remove" aria-label="Tirar esta foto" title="Tirar foto">${icon('close')}</button>
      </span>`}
    </div>
    ${!readonly && originalOf(ref) ? '<button type="button" class="photo-undo" data-action="photo-whole">Desfazer recorte</button>' : ''}
  </li>`;
}

function addPhoto(ref) {
  const grid = document.querySelector('#contentForm [data-photos]');
  if (!grid || grid.querySelector(`input[value="${CSS.escape(ref)}"]`)) return;
  grid.insertAdjacentHTML('beforeend', photoItem(ref));
}

// Fotos novas (enviadas ou coladas): com a opção ligada, tiram o fundo e ficam no padrão do site
// (quadrado branco 1200 px, produto centralizado, WebP); depois sobem e entram na lista.
let photoQueue = Promise.resolve();
// Destino da foto: a ficha aberta (padrão) ou uma linha da conferência de vários.
const drawerPhotos = () => ({
  studio: () => document.querySelector('#contentForm [data-photo-studio]')?.checked ?? true,
  status: () => document.querySelector('#contentForm [data-photo-status]'),
  add: addPhoto,
  saveHint: '“Salvar texto e fotos”'
});
function addPhotos(files, target = drawerPhotos()) {
  const images = files.filter(f => f.type.startsWith('image/'));
  if (!images.length) return photoQueue;
  photoQueue = photoQueue.then(async () => {
    const studio = target.studio();
    const status = target.status();
    const say = text => { if (status) status.textContent = text; };
    let kept = 0;
    try {
      for (const [k, file] of images.entries()) {
        const n = images.length > 1 ? ` ${k + 1} de ${images.length}` : '';
        say(studio ? `Tirando o fundo da foto${n}… (a primeira demora um pouco)` : `Enviando foto${n}…`);
        let upload = file, prepared = false, cut = false;
        if (studio) {
          const { blob, removed, method } = await prepareProductPhoto(file);
          upload = photoFile(blob, file);
          prepared = true;
          if (!removed) kept++;
          cut = canUndoCut(method);
        }
        say(`Enviando foto${n}…`);
        const { ref } = await uploadFile(upload, 'product', { prepared });
        if (cut) rememberOriginal(ref, file);
        target.add(ref);
      }
      say('');
      toast(kept ? `Foto(s) prontas, mas ${kept} ficou(aram) com o fundo original. Toque em ${target.saveHint}.` : `Foto(s) prontas. Toque em ${target.saveHint} para guardar.`, kept ? 'warn' : 'info');
    } catch (error) {
      say('');
      toast(error.message, 'danger');
    }
  });
  return photoQueue;
}

// Ctrl+V com a ficha do anúncio aberta: a imagem copiada vira foto do produto.
// Na conferência de vários, a foto vai para a linha em que a pessoa clicou por último.
document.addEventListener('paste', event => {
  const files = [...(event.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
  if (!files.length) return;
  const row = document.querySelector('.rev-list[data-mode="send"] .rev-row.is-active');
  if (document.querySelector('.rev-list[data-mode="send"]')) {
    event.preventDefault();
    if (row?.querySelector('.rev-add')) addPhotos(files, rowPhotos(row));
    else toast('Clique primeiro no anúncio que vai receber a foto e aperte Ctrl+V de novo.', 'info');
    return;
  }
  if (!document.querySelector('#contentForm [data-photos]')) return;
  event.preventDefault();
  addPhotos(files);
});
// Marca a linha "ativa" da conferência (recebe o Ctrl+V).
document.addEventListener('pointerdown', event => {
  const row = event.target.closest?.('.rev-list[data-mode="send"] .rev-row');
  if (!row) return;
  document.querySelectorAll('.rev-row.is-active').forEach(r => r !== row && r.classList.remove('is-active'));
  row.classList.add('is-active');
});
function rowPhotos(row) {
  return {
    studio: () => document.getElementById('revStudio')?.checked ?? true,
    status: () => row.querySelector('[data-rev-status]'),
    add(ref) {
      const list = row.querySelector('.rev-photos');
      if (list.querySelector(`[data-ref="${CSS.escape(ref)}"]`)) return;
      list.querySelector('.rev-nophoto')?.remove();
      list.insertAdjacentHTML('beforeend', reviewPhoto(ref, true));
      // Faltava só a foto: agora está completo, já marca para mandar.
      if (row.dataset.onlyPhoto === '1') {
        row.querySelector('.rev-missing')?.remove();
        const box = row.querySelector('input[data-change="rev-pick"]');
        if (box && !box.disabled) { box.checked = true; row.classList.remove('is-off'); }
      }
      reviewCount();
    },
    saveHint: '“Mandar” ou “Salvar”'
  };
}

let mediaTimer;
async function loadMedia(search) {
  const box = document.getElementById('mediaList');
  if (!box) return;
  try {
    const result = await get('/media', { search });
    if (!result.available) {
      box.innerHTML = notice('Esta lista só funciona quando o portal está aberto no computador da loja. Use o botão “Enviar fotos”.', 'info');
      return;
    }
    box.innerHTML = result.files.length
      ? `<ul>${result.files.map(f => `<li><button class="media-item" data-action="add-media" data-ref="${esc(f.ref)}">${icon(f.image ? 'image' : 'file')}<span class="mono">${esc(f.ref)}</span><small>${num(Math.ceil(f.size / 1024))} KB · ${esc(relative(f.modifiedAt))}</small></button></li>`).join('')}</ul>`
      : empty({ title: 'Nenhuma foto encontrada', text: 'Coloque as fotos na pasta de fotos do portal, no computador da loja, ou use “Enviar fotos”.', ic: 'folder' });
  } catch (error) {
    box.innerHTML = notice(esc(error.message), 'danger');
  }
}

// Recarrega o quadro e reabre a ficha com os dados novos.
async function afterChange(ctx, id) {
  ctx.invalidate();
  // Lista e ficha ao mesmo tempo (antes, uma depois da outra).
  await Promise.all([ctx.refresh(), view.open(ctx, id)]);
  ctx.refreshBadges();
}

// ---------------------------------------------------------------------------
// Conferir vários (modo "Marcar vários"): fotos, título e o que falta de cada um numa lista só.
// mode 'send': quem prepara tira foto errada, corrige o título e manda para aprovação.
// mode 'approve': quem aprova confere e aprova (já entra no site).
// ---------------------------------------------------------------------------
function reviewPhoto(ref, editable) {
  const remote = /^https:\/\//.test(ref);
  return `<li class="rev-photo" data-ref="${esc(ref)}">
    ${remote ? `<img src="${esc(ref)}" alt="" loading="lazy" decoding="async">` : `<span class="photo-file">${icon('image')}</span>`}
    ${editable ? `<button type="button" class="rev-photo-x" data-action="rev-photo-remove" aria-label="Tirar esta foto" title="Tirar esta foto">${icon('close')}</button>
    <button type="button" class="rev-photo-main" data-action="rev-photo-first" aria-label="Usar como foto principal" title="Usar como principal">Principal</button>` : ''}
  </li>`;
}
function reviewRow(r, mode) {
  const editable = mode === 'send' && r.canEdit;
  const busy = ['pending', 'running'].includes(r.agent?.status);
  const ready = !r.missing.length && !busy;
  const agentTag = busy ? tag('IA preparando', 'info') : r.agent?.status === 'done' ? tag('IA preparou', 'ok') : r.agent?.status === 'failed' ? tag('IA não conseguiu', 'danger') : '';
  const onlyPhoto = r.missing.length === 1 && r.missing[0] === 'pelo menos uma foto';
  return `<li class="rev-row${ready ? '' : ' is-off'}" data-only-photo="${onlyPhoto ? 1 : 0}" data-rev="${esc(r.id)}" data-title="${esc(r.title)}" data-refs="${esc(JSON.stringify(r.imageRefs))}">
    <label class="rev-check"><input type="checkbox" data-change="rev-pick"${ready ? ' checked' : ''}${busy ? ' disabled' : ''} aria-label="${mode === 'send' ? 'Mandar' : 'Aprovar'} ${esc(r.name)}"><span>${mode === 'send' ? 'Mandar' : 'Aprovar'}</span></label>
    <div class="rev-main">
      <div class="rev-head"><strong>${esc(r.name)}</strong>${agentTag}${r.sellAs ? tag(r.sellAs, 'neutral') : ''}${r.price != null ? `<span class="mono rev-price">${money(r.price)}</span>` : ''}</div>
      ${editable ? `<label class="rev-title"><span class="sr-only">Nome no anúncio</span><input type="text" value="${esc(r.title)}" maxlength="160" placeholder="Nome do produto no anúncio"></label>` : `<p class="rev-title-ro">${esc(r.title || 'Sem nome no anúncio ainda')}</p>`}
      <ul class="rev-photos">${r.imageRefs.map(ref => reviewPhoto(ref, editable)).join('') || '<li class="rev-nophoto">Sem foto</li>'}</ul>
      ${editable ? `<div class="rev-add">
        ${button('Colar imagem', { action: 'rev-paste', icon: 'image', variant: 'small' })}
        <label class="btn small ghost">${icon('upload')}<span>Enviar fotos</span><input type="file" accept="image/*" multiple hidden data-change="rev-upload"></label>
        <span class="photo-status" data-rev-status role="status" aria-live="polite"></span>
      </div>` : ''}
      ${r.missing.length ? `<p class="rev-missing">Falta: ${esc(r.missing.join(', '))}. <span>Abra a ficha para completar.</span></p>` : ''}
      ${r.agent?.dimsEstimated ? '<p class="rev-warn">Medidas e peso estimados pela IA: confira com a fita e a balança.</p>' : ''}
      ${r.agent?.notes ? `<details class="rev-notes"><summary>Recado da IA</summary><p>${esc(r.agent.notes)}</p></details>` : ''}
      <div class="rev-actions">
        ${button('Abrir ficha completa', { action: 'rev-open', icon: 'arrow', variant: 'ghost small', data: { id: r.id } })}
        ${editable && r.canAgent ? button('Pedir para a IA de novo', { action: 'rev-agent', icon: 'sync', variant: 'ghost small', data: { id: r.id } }) : ''}
      </div>
    </div>
  </li>`;
}
function reviewCount() {
  const n = document.querySelectorAll('.rev-row input[data-change="rev-pick"]:checked').length;
  const mode = document.querySelector('.rev-list')?.dataset.mode;
  const label = mode === 'approve' ? `Aprovar e publicar ${num(n)}` : `Mandar ${num(n)} para aprovação`;
  document.querySelectorAll('[data-action="bulk-review-save"]').forEach(b => {
    const span = b.querySelector('span');
    if (span) span.textContent = n ? label : (mode === 'approve' ? 'Salvar' : 'Salvar mudanças');
  });
  const out = document.getElementById('revCount');
  if (out) out.textContent = n === 1 ? '1 marcado' : `${num(n)} marcados`;
}

// Ordem do rodapé: ações destrutivas à esquerda, avanço principal à direita.
const FOOTER_ORDER = { archived: 0, blocked: 1, preparing: 2, selected: 3, review: 4, approved: 5 };
function renderFooter(item) {
  const transitions = [...item.transitions].sort((a, b) => (FOOTER_ORDER[a.to] ?? 3) - (FOOTER_ORDER[b.to] ?? 3));
  const buttons = transitions.map(t => button(t.label, {
    action: 'transition',
    variant: t.to === 'approved' ? 'primary' : ['blocked', 'archived'].includes(t.to) ? 'ghost danger-text' : t.to === 'review' ? 'primary' : 'ghost',
    data: { to: t.to, requires: t.requires || '', label: t.label }
  }));
  return buttons.join('');
}

// "Próximo passo": diz, em uma frase, o que quem está olhando precisa fazer agora — e onde fica o botão.
function nextStep(item, workflow) {
  const can = to => item.transitions.some(t => t.to === to);
  const pendingSite = (item.channels || []).some(c => c.id === 'site' && item.listings?.site?.status !== 'done');
  const agent = ['selected', 'preparing'].includes(item.stage) ? item.agent?.status : null;
  const nextMarket = Object.entries(MARKETS).find(([id]) => canBulkMarket(id, item))?.[1];
  let text = '';
  if (agent === 'pending' || agent === 'running') text = 'O agente de IA está preparando as fotos e o texto. Leva uns 2 minutos. Pode fechar: quem confere recebe um aviso quando ficar pronto.';
  else if (needsPerson(item) && item.can.editContent) text = 'O agente preparou o anúncio, mas ficou em dúvida e não publicou. Veja os motivos em <strong>Agente de IA</strong>, corrija aqui embaixo, toque em <strong>Salvar texto e fotos</strong> e depois em <strong>Colocar à venda</strong>, no rodapé.';
  else if (item.auto && agent === 'done' && item.stage === 'preparing') text = 'O agente preparou e conferiu. Vai para a venda sozinho em alguns minutos.';
  else if (agent === 'done' && item.stage === 'preparing' && item.can.editContent) text = 'O agente de IA preparou as fotos e o texto. Confira tudo aqui embaixo e corrija o que precisar (se mudar algo, toque em <strong>Salvar texto e fotos</strong>). Depois toque em <strong>Mandar para aprovação</strong>, no rodapé.';
  else if (item.stage === 'selected' && can('preparing')) text = 'Toque em <strong>Começar a preparar</strong>, no rodapé.';
  else if (item.stage === 'preparing' && item.can.editContent) text = 'Preencha <strong>Texto e fotos do anúncio</strong> aqui embaixo, toque em <strong>Salvar texto e fotos</strong> e depois em <strong>Mandar para aprovação</strong>, no rodapé.';
  else if (item.stage === 'review' && can('approved')) text = 'Confira o texto e as fotos aqui embaixo. Se estiver tudo certo, toque em <strong>Aprovar</strong>, no rodapé.';
  else if (item.stage === 'approved' && item.can.publish && pendingSite) text = 'Aprovado! Desça até <strong>Onde está à venda</strong> e toque em <strong>Colocar à venda no site</strong>.';
  else if (item.stage === 'approved' && nextMarket) text = `Aprovado! Desça até <strong>Onde está à venda</strong> e toque em <strong>Colocar à venda ${nextMarket.at}</strong>.`;
  else if (item.stage === 'approved' && item.can.publish) text = 'Aprovado! Anuncie na Shopee e no Mercado Livre e marque <strong>Já anunciei</strong> em cada um, lá embaixo.';
  // "Cada um faz a sua parte": quem não prepara fica sabendo que a vez é da pessoa de Vendas na internet.
  else if (workflow?.split && ['selected', 'preparing'].includes(item.stage)) text = 'Esperando a pessoa de Vendas na internet preparar fotos e texto. Quando ela mandar, aparece no seu Início para aprovar.';
  else if (workflow?.split && item.stage === 'approved') text = 'Aprovado. Agora a pessoa de Vendas na internet coloca à venda.';
  return text ? `<div class="next-step">${notice(`<strong>Próximo passo:</strong> ${text}`, 'info')}</div>` : '';
}

function renderItem(ctx, item, entries, campaigns, channels, product = null) {
  const p = item.productSnapshot;
  const c = item.content || {};
  const campaign = campaigns.find(x => x.id === item.campaignId);
  const stepIndex = QUEUE_FLOW.indexOf(item.stage);

  const steps = `<ol class="steps" aria-label="Caminho até a venda">${QUEUE_FLOW.map((s, i) => `<li class="${i < stepIndex ? 'is-done' : i === stepIndex ? 'is-current' : ''}"${i === stepIndex ? ' aria-current="step"' : ''}>${esc(QUEUE_STAGES[s].label)}</li>`).join('')}</ol>`;

  const facts = `<dl class="facts">
    <div><dt>Código</dt><dd class="mono">${esc(p.sku || '—')}</dd></div>
    <div><dt>Estoque</dt><dd class="mono">${num(p.stock)}</dd></div>
    <div><dt>Vende como</dt><dd>${item.sellAs ? `${esc(item.sellAs.description)} com ${num(item.sellAs.factor)} ${esc(p.unit || 'un')}` : `Unidade${p.unit ? ` (${esc(p.unit)})` : ''}`}</dd></div>
    <div><dt>Preço na loja</dt><dd class="mono">${money(p.basePrice)}</dd></div>
    <div><dt>Período da promoção</dt><dd>${item.promoStart ? `${date(item.promoStart)} a ${date(item.promoEnd)}` : '—'}</dd></div>
    <div><dt>Prioridade</dt><dd>${esc(item.priority)}</dd></div>
    <div><dt>Campanha</dt><dd>${campaign ? `<a href="#/campanhas/${esc(campaign.id)}">${esc(campaign.name)}</a>` : '—'}</dd></div>
    <div><dt>Escolhido por</dt><dd>${esc(item.requestedBy?.name || '—')} <small>${date(item.createdAt)}</small></dd></div>
  </dl>
  ${item.notes ? `<blockquote class="note-quote"><span>Recado do dono</span>${esc(item.notes)}</blockquote>` : ''}
  <section class="section"><h3>Onde vender e por quanto</h3>${pricingSummary(item, { showCost: ['owner', 'manager'].includes(ctx.user.role) })}</section>`;

  // Quem prepara (sem o editor de preços) pode corrigir a variação escolhida errada (KG → saco).
  const sellAsBox = !item.can.editPricing && item.can.changeSellAs && product?.packages?.length ? `
    <section class="section sell-as-fix">
      <h3>Vende como</h3>
      <p class="hint">Se o dono escolheu a variação errada (ex.: KG em vez do saco), troque aqui. O preço vira o da loja para a variação escolhida.</p>
      <div class="inline-actions select-inline">
        <select id="sellAsPick" aria-label="Variação para vender">
          <option value=""${!item.sellAs ? ' selected' : ''}>Unidade (${esc(product.unit || 'un')}) · ${money(product.basePrice)}</option>
          ${product.packages.map(pk => `<option value="${esc(pk.id || pk.unit)}"${item.sellAs?.id === String(pk.id || pk.unit) ? ' selected' : ''}>${esc(pk.description || pk.unit)} com ${num(pk.factor)} ${esc(product.unit || 'un')} · ${money(pk.price)}</option>`).join('')}
        </select>
        ${button('Trocar variação', { action: 'change-sell-as', icon: 'sync', variant: 'small' })}
      </div>
    </section>` : '';
  const pricing = item.can.editPricing ? `
    <details class="section">
      <summary><h3>Mudar onde vender, preços e prioridade</h3></summary>
      <form data-form="pricing" class="form-grid">
        <div class="full">${pricingEditor({ channels, product: p, selected: item.channels, promoStart: item.promoStart, promoEnd: item.promoEnd, showCost: ['owner', 'manager'].includes(ctx.user.role),
          unit: product ? { price: product.basePrice, cost: product.cost, stock: product.stock, unit: product.unit } : null, packages: product?.packages || [], sellAs: item.sellAs?.id || '' })}</div>
        ${field('priority', 'Prioridade', { type: 'select', options: PRIORITIES, value: item.priority })}
        ${field('campaignId', 'Faz parte de uma campanha?', { type: 'select', value: item.campaignId, options: [['', 'Não'], ...campaigns.map(x => [x.id, x.name])] })}
        ${field('notes', 'Recado para quem prepara o anúncio', { type: 'textarea', full: true, rows: 2, value: item.notes, max: 2000 })}
        <div class="form-error full" aria-live="polite"></div>
        <div class="full form-actions"><button class="btn" type="submit">${icon('check')}<span>Salvar preços</span></button></div>
      </form>
    </details>` : '';

  // Atenção: o teste mediaRows.includes('Não encontrado') logo abaixo depende deste texto.
  const mediaRows = (item.mediaCheck || []).map(m => `<li>${icon('image')}<span class="mono">${esc(m.ref)}</span>${m.exists === true ? tag('Encontrado', 'ok') : m.exists === false ? tag('Não encontrado', 'danger') : tag('Conferir no computador da loja', 'muted')}</li>`).join('');
  const content = item.can.editContent ? `
    <section class="section">
      <h3>Texto e fotos do anúncio</h3>
      <form data-form="content" class="form-grid" id="contentForm">
        ${field('title', 'Nome do produto no anúncio', { full: true, value: c.title, max: 160, required: true })}
        ${field('description', 'Descrição', { type: 'textarea', full: true, rows: 7, value: c.description, max: 20000, hint: 'Escreva pelo menos 30 letras para poder mandar para aprovação. Conte para que serve, medidas, composição e indicação.' })}
        <div class="field full"><label for="seoTitle">Título para o Google</label><input id="seoTitle" name="seoTitle" maxlength="70" value="${esc(c.seoTitle)}" data-input="counter"><small class="hint counter">${(c.seoTitle || '').length}/70</small></div>
        <div class="field full"><label for="seoDescription">Descrição para o Google</label><textarea id="seoDescription" name="seoDescription" maxlength="320" rows="2" data-input="counter">${esc(c.seoDescription)}</textarea><small class="hint counter">${(c.seoDescription || '').length}/320</small></div>
        <fieldset class="field full site-fields"><legend>O que aparece no site</legend>
          <div class="form-grid">
            ${field('siteCategory', 'Categoria do site', { type: 'select', value: c.siteCategory, options: [['', 'Escolha…'], ...siteCategories.map(c => [c.id, c.active === false ? `${c.name} (escondida no site)` : c.name])] })}
            ${field('pet', 'Pet', { type: 'select', value: c.pet, options: [['', 'Escolha…'], ...Object.entries(SITE_PETS)] })}
            ${field('brand', 'Marca', { value: c.brand, max: 80 })}
            ${field('tag', 'Selo na foto do produto', { type: 'select', value: c.tag, options: SITE_TAGS.map(t => [t, t || 'Nenhum (na promoção aparece “Oferta”)']) })}
            ${field('measureValue', 'Medida', { type: 'number', min: 0, step: '0.001', value: c.measureValue ?? '', hint: 'Ex.: 15 para 15 kg; 1 para 1 unidade.' })}
            ${field('measureUnit', 'Unidade', { type: 'select', value: c.measureUnit || 'un', options: Object.entries(SITE_UNITS) })}
            ${field('weightKg', 'Peso para frete (kg)', { type: 'number', min: 0, step: '0.001', value: c.weightKg ?? '', hint: 'Preencha quando a medida não for em kg.' })}
            <div class="field full dims-row"><span class="field-label">Medidas da embalagem (cm) — para o frete dos Correios e Jadlog</span>
              <div class="dims">
                ${field('heightCm', 'Altura', { type: 'number', min: 0, step: '0.1', value: c.heightCm ?? '' })}
                ${field('widthCm', 'Largura', { type: 'number', min: 0, step: '0.1', value: c.widthCm ?? '' })}
                ${field('lengthCm', 'Comprimento', { type: 'number', min: 0, step: '0.1', value: c.lengthCm ?? '' })}
              </div>
              ${item.agent?.dimsEstimated ? notice('<strong>Medidas e peso estimados pela IA.</strong> Confira com a fita métrica e a balança e corrija aqui antes de mandar para aprovação.', 'warn') : ''}
              <small class="hint">Pode deixar em branco: o frete usa uma caixa padrão pelo peso.</small></div>
            ${field('short', 'Resumo curto (aparece na vitrine do site)', { full: true, value: c.short, max: 160, placeholder: 'Ex.: Mix de carnes, sem corantes, 4 fontes de proteína animal.' })}
            ${field('specs', 'Detalhes (um por linha, assim: Nome: valor)', { type: 'textarea', full: true, rows: 4, value: (c.specs || []).map(x => `${x.label}: ${x.value}`).join('\n'), placeholder: 'Porte: Médio e grande\nFase: Adulto' })}
          </div>
        </fieldset>
        <div class="field full"><span class="field-label">Fotos — a primeira é a principal no site</span>
          <ul class="photo-grid" data-photos>${(c.imageRefs || []).map(photoItem).join('')}</ul>
          <div class="inline-actions">
            <label class="btn small">${icon('upload')}<span>Enviar fotos</span><input type="file" accept="image/*" multiple hidden data-change="upload-photos"></label>
            ${button('Colar imagem', { action: 'paste-photo', icon: 'image', variant: 'small' })}
            ${ctx.config.mediaAvailable ? button('Escolher do computador da loja', { action: 'pick-media', icon: 'folder', variant: 'ghost small' }) : ''}
          </div>
          <label class="check photo-studio"><input type="checkbox" data-photo-studio checked><span>Tirar o fundo e deixar no padrão do site (quadrado, fundo branco, mesmo tamanho)</span></label>
          <p class="photo-status" data-photo-status role="status" aria-live="polite"></p>
          <small class="hint">Dica: clique com o botão direito numa imagem → “Copiar imagem” e aperte Ctrl+V aqui.</small>
        </div>
        ${mediaRows.includes('Não encontrado') ? `<ul class="media-check full">${mediaRows}</ul>` : ''}
        ${field('siteNotes', 'Anotações da equipe (não aparecem no site)', { type: 'textarea', full: true, rows: 2, value: c.siteNotes, max: 2000 })}
        <div class="form-error full" aria-live="polite"></div>
        <div class="full form-actions"><button class="btn" type="submit">${icon('check')}<span>Salvar texto e fotos</span></button></div>
      </form>
    </section>` : `
    <section class="section">
      <h3>Texto e fotos do anúncio</h3>
      <dl class="facts one-col">
        <div><dt>Nome no anúncio</dt><dd>${esc(c.title || '—')}</dd></div>
        <div><dt>Descrição</dt><dd class="prose">${c.description ? esc(c.description).replaceAll('\n', '<br>') : '<span class="muted">Ainda não escrita</span>'}</dd></div>
        <div><dt>Título para o Google</dt><dd>${esc(c.seoTitle || '—')}</dd></div>
        <div><dt>Descrição para o Google</dt><dd>${esc(c.seoDescription || '—')}</dd></div>
        <div><dt>No site</dt><dd>${esc([categoryName(c.siteCategory), SITE_PETS[c.pet], c.brand, c.measureValue ? `${c.measureValue} ${c.measureUnit}` : '', c.weightKg ? `${c.weightKg} kg para frete` : '', c.heightCm && c.widthCm && c.lengthCm ? `caixa ${c.heightCm}×${c.widthCm}×${c.lengthCm} cm` : '', c.tag].filter(Boolean).join(' · ') || '—')}</dd></div>
        <div><dt>Resumo</dt><dd>${esc(c.short || '—')}</dd></div>
        ${(c.specs || []).length ? `<div><dt>Detalhes</dt><dd>${c.specs.map(x => `${esc(x.label)}: ${esc(x.value)}`).join('<br>')}</dd></div>` : ''}
        <div><dt>Anotações da equipe</dt><dd>${esc(c.siteNotes || '—')}</dd></div>
      </dl>
      ${(c.imageRefs || []).length ? `<ul class="photo-grid readonly">${c.imageRefs.map(ref => photoItem(ref, { readonly: true })).join('')}</ul>` : '<p class="muted">Nenhuma foto ainda.</p>'}
    </section>`;

  const publication = ['approved', 'published'].includes(item.stage) || listingsOf(item).some(l => l.listing.status === 'done') ? `
    <section class="section">
      <h3>Onde está à venda</h3>
      <ul class="listing-list">${listingsOf(item).map(({ channel, listing }) => {
        const site = channel.integration === 'site';
        const done = listing.status === 'done';
        const status = LISTING_STATUS[listing.status] || LISTING_STATUS.idle;
        const can = item.can.publish;
        const market = MARKETS[channel.id] && (item.can[channel.id] || listing.auto) ? marketCard(channel.id, listing) : null;
        const actions = !can ? '' : market ? (item.can[channel.id] ? market.actions : '') : site
          ? (done ? button('Tirar do site', { action: 'remove-listing', icon: 'pause', variant: 'ghost small danger-text', data: { channel: channel.id } })
                  : button('Colocar à venda no site', { action: 'publish-site', icon: 'send', variant: 'primary small' }))
          : (done ? [
              listing.needsUpdate ? button('Já atualizei o anúncio', { action: 'record-listing', icon: 'check', variant: 'primary small', data: { channel: channel.id } }) : '',
              button('Desmarcar', { action: 'remove-listing', icon: 'close', variant: 'ghost small', data: { channel: channel.id } })
            ].join('')
                  : button('Já anunciei', { action: 'record-listing', icon: 'check', variant: 'primary small', data: { channel: channel.id } }));
        return `<li class="listing">
          <div class="listing-head"><strong>${esc(channel.name)}</strong>${tag(status.label, status.tone)}${listing.needsUpdate ? tag(market?.warning || 'O preço mudou: atualize o anúncio', 'warn') : ''}</div>
          <p class="listing-meta">
            ${done ? `${site ? 'No site' : 'Anunciado'} desde ${dateTime(listing.publishedAt)}${listing.by ? ` · ${esc(listing.by)}` : ''}` : site ? 'Ainda não está no site.' : market ? market.text : channel.id === 'shopee' && item.can.sheet ? 'Entra sozinho na <a href="#/planilha-shopee">planilha da Shopee</a>, para subir todos de uma vez. Se já anunciou à mão, toque em “Já anunciei”.' : `Anuncie em ${esc(channel.name)} e depois toque em “Já anunciei” para guardar o link.`}
            ${listing.externalId && !site ? ` · código <span class="mono">${esc(listing.externalId)}</span>` : ''}
            ${listing.url ? ` · <a href="${esc(listing.url)}" target="_blank" rel="noopener noreferrer">ver ${site ? 'no site' : 'anúncio'} ${icon('external')}</a>` : ''}
            ${done && market ? `<br>${market.text}` : ''}
          </p>
          ${market?.problem || ''}
          ${actions ? `<div class="listing-actions">${actions}</div>` : ''}
        </li>`;
      }).join('')}</ul>
    </section>` : '';

  const stageHistory = (item.stageHistory || []).slice().reverse();
  const historyHtml = `
    <section class="section">
      <h3>Histórico</h3>
      ${stageHistory.length || entries.length ? `<ul class="timeline">
        ${stageHistory.map(h => `<li><span class="tl-when">${dateTime(h.at)}</span><span class="tl-what"><strong>${esc(h.by)}</strong> mudou para ${statusTag(QUEUE_STAGES, h.to)}${h.note ? `<q>${esc(h.note)}</q>` : ''}</span></li>`).join('')}
        ${entries.filter(e => e.action !== 'queue.stage').map(e => `<li><span class="tl-when">${dateTime(e.at)}</span><span class="tl-what"><strong>${esc(e.actorName)}</strong> ${esc(e.summary)}</span></li>`).join('')}
      </ul>` : '<p class="muted">Nada mudou ainda.</p>'}
    </section>`;

  return `${steps}${item.stage === 'blocked' ? notice('Produto pausado. O motivo está no histórico, mais abaixo.', 'danger') : nextStep(item, ctx.workflow)}${facts}${sellAsBox}${pricing}${agentBox(item)}${content}${publication}${historyHtml}`;
}

// O que o agente de IA fez neste anúncio: recados, de onde tirou, quanto custou e o botão de pedir/refazer.
function agentBox(item) {
  const a = item.agent;
  const can = item.can?.runAgent;
  if (!a && !can) return '';
  const working = a && ['pending', 'running'].includes(a.status);
  let body = '';
  if (!a) body = '<p class="muted">O agente de IA pode pesquisar as fotos e o texto deste produto na internet. Você confere antes de mandar para aprovação.</p>';
  else if (working) body = notice('Preparando as fotos e o texto… leva uns 2 minutos.', 'info');
  else if (a.status === 'failed') body = notice(`<strong>Não deu certo:</strong> ${esc(a.error || 'erro desconhecido')}`, 'danger');
  else if (a.status === 'done') {
    const sources = (a.sources || []).map(url => { try { return `<li><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(new URL(url).hostname.replace(/^www\./, ''))} ${icon('external')}</a></li>`; } catch { return ''; } }).join('');
    const doubts = openDoubts(a);
    body = `${doubts.length ? notice(`<strong>O que conferir:</strong><ul>${doubts.map(d => `<li>${esc(d)}</li>`).join('')}</ul>`, 'warn') : a.notes ? notice(`<strong>Confira:</strong> ${esc(a.notes)}`, 'warn') : notice(item.auto ? 'Fotos e texto prontos, conferidos duas vezes.' : 'Fotos e texto preenchidos. Confira antes de mandar para aprovação.', 'ok')}
      <dl class="facts">
        <div><dt>Preparado</dt><dd>${dateTime(a.finishedAt)}</dd></div>
        <div><dt>Fotos</dt><dd>${num(a.photosKept || 0)} de ${num(a.photosFound || 0)} achadas</dd></div>
        <div><dt>Medidas da embalagem</dt><dd>${a.dimsEstimated ? tag('Estimadas: conferir', 'warn') : tag('Da internet', 'ok')}</dd></div>
        ${a.costUsd != null ? `<div><dt>Custo</dt><dd class="mono">US$ ${esc(Number(a.costUsd).toFixed(3))}</dd></div>` : ''}
      </dl>
      ${sources ? `<p class="hint">Tirado de:</p><ul class="agent-sources">${sources}</ul>` : ''}`;
  }
  const action = can ? button(!a ? 'Preparar com IA' : a.status === 'failed' ? 'Tentar de novo' : 'Pesquisar de novo', { action: 'agent-run', icon: 'sync', variant: !a || a.status === 'failed' ? 'primary small' : 'ghost small' }) : '';
  return `<section class="section agent-box"><h3>Agente de IA</h3>${body}${action ? `<div class="inline-actions">${action}</div>` : ''}${a?.status === 'done' && can ? '<p class="hint">Pesquisar de novo só completa o que estiver em branco: o que você já preencheu ou mudou continua.</p>' : ''}</section>`;
}
