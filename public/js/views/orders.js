// Pedidos do site próprio e, com a conta ligada, da Shopee e do Mercado Livre (só para ver: lá é que se manda).
// Os do site chegam do servidor dele (POST /api/store/orders) já com o pagamento.
// A equipe move o andamento aqui (separando, pronto para retirar, enviado com rastreio, entregue)
// e o site mostra o mesmo andamento para o cliente.
import { get, post } from '../api.js';
import { esc, icon, money, num, dateTime, pageHead, empty, openDrawer, statusTag, toast, confirmDialog, button, notice } from '../ui.js';
import { ORDER_STATUS, PAYMENT_STATUS, PAYMENT_METHODS, DELIVERY_METHODS, MARKETS } from '../../shared/domain.js';

const total = o => o.totals?.total ?? o.total ?? 0;
const placeOf = o => (MARKETS[o.channel] ? o.channel : 'site');
const PANELS = { shopee: 'https://seller.shopee.com.br/portal/sale/order', mercadolivre: 'https://www.mercadolivre.com.br/vendas/omni/lista' };

const view = {
  id: 'pedidos',
  title: 'Pedidos',
  icon: 'orders',

  load: () => get('/orders'),

  render({ state, data }) {
    const { connected } = data;
    const markets = Object.keys(MARKETS).filter(id => data.markets?.includes(id) || data.orders.some(o => o.channel === id));
    const both = markets.length > 0;
    const places = [['', 'Todos'], ['site', 'Site'], ...markets.map(id => [id, MARKETS[id].name])];
    const place = places.some(([id]) => id === state.place) ? state.place : '';
    const orders = data.orders.filter(o => !place || placeOf(o) === place);
    const at = ['no site', ...markets.map(id => MARKETS[id].at)];
    const head = pageHead({
      title: 'Pedidos',
      lead: both ? `Compras feitas ${at.slice(0, -1).join(', ')} e ${at.at(-1)}. Nos pedidos do site, mude a situação aqui. Os outros são enviados pelo painel ${markets.map(id => MARKETS[id].of).join(' ou ')} e se atualizam sozinhos.`
        : 'Compras feitas no site da loja. Mude a situação do pedido aqui e o cliente vê a mesma coisa no site.'
    }) + (both ? `<div class="q-filters" role="group" aria-label="Mostrar só os de um lugar de venda"><div class="chips">${places.map(([id, label]) => `<label class="chip"><input type="radio" name="orderPlace" value="${id}" data-change="place"${place === id ? ' checked' : ''}><span>${label}<b class="chip-n mono">${num(data.orders.filter(o => !id || placeOf(o) === id).length)}</b></span></label>`).join('')}</div></div>` : '');
    if (!orders.length) {
      return `${head}<section class="panel">${empty({
        title: connected ? 'Nenhum pedido ainda' : 'O site ainda não está ligado',
        text: both ? 'Quando alguém comprar, o pedido aparece aqui.' : connected ? 'Quando alguém comprar no site, o pedido aparece aqui.' : 'O site da loja ainda não foi ligado ao portal. Quem instalou o portal precisa fazer essa ligação.',
        action: `<a class="btn" href="#/integracoes">${icon('link')}<span>Ver conexões</span></a>`, ic: 'orders'
      })}</section>`;
    }
    const filter = state.status || '';
    const list = filter ? orders.filter(o => o.status === filter) : orders;
    const paid = orders.filter(o => !['aguardando_pagamento', 'cancelado'].includes(o.status));
    return `${head}
      <div class="stat-strip">
        ${Object.entries(ORDER_STATUS).map(([k, v]) => {
          const n = orders.filter(o => o.status === k).length;
          return n || filter === k ? `<button class="stat-btn${filter === k ? ' is-active' : ''}" data-action="status" data-status="${k}" aria-pressed="${filter === k}"><strong>${num(n)}</strong> ${esc(v.label)}</button>` : '';
        }).join('')}
        <span><strong>${money(paid.reduce((t, o) => t + total(o), 0))}</strong> em pedidos pagos</span>
      </div>
      <section class="panel flush"><div class="table-wrap"><table class="table">
      <thead><tr><th scope="col">Pedido</th><th scope="col">Cliente</th><th scope="col">Data</th><th scope="col">Entrega</th><th scope="col" class="num">Total</th><th scope="col">Situação</th></tr></thead>
      <tbody>${list.map(o => `<tr class="row-link" data-action="open" data-id="${esc(o.id)}" tabindex="0">
        <td class="mono">${esc(o.number)}${both ? `<span class="sub">${esc(MARKETS[o.channel]?.name || 'Site')}</span>` : ''}</td><td>${esc(o.customer?.name || '—')}<span class="sub">${esc(o.customer?.phone || o.customer?.email || '')}</span></td>
        <td class="nowrap">${dateTime(o.createdAt)}</td>
        <td>${esc(DELIVERY_METHODS[o.delivery?.method] || o.delivery?.label || '—')}</td>
        <td class="num mono">${money(total(o))}<span class="sub">${esc(MARKETS[o.channel] ? 'Pago lá' : PAYMENT_METHODS[o.payment?.method] || '')}</span></td>
        <td>${statusTag(ORDER_STATUS, o.status)}</td></tr>`).join('')}
      </tbody></table></div></section>`;
  },

  async open(ctx, id) {
    const order = ctx.data?.orders?.find(o => o.id === id);
    if (!order) return;
    ctx.state.current = order;
    const a = order.delivery?.address;
    const t = order.totals || {};
    const market = MARKETS[order.channel];
    openDrawer({
      eyebrow: statusTag(ORDER_STATUS, order.status),
      title: `Pedido ${order.number}`,
      body: `<dl class="facts">
        <div><dt>Cliente</dt><dd>${esc(order.customer?.name || '—')}${order.customer?.cpf ? `<span class="mono sub">CPF ${esc(order.customer.cpf)}</span>` : ''}</dd></div>
        <div><dt>Contato</dt><dd>${esc(market ? `Pelas mensagens ${market.of}` : [order.customer?.phone, order.customer?.email].filter(Boolean).join(' · ') || '—')}</dd></div>
        <div><dt>Data</dt><dd>${dateTime(order.createdAt)}</dd></div>
        <div><dt>Pagamento</dt><dd>${esc(market ? market.at.replace(/^n/, 'N') : PAYMENT_METHODS[order.payment?.method] || '—')} · ${esc(PAYMENT_STATUS[order.payment?.status] || '—')}${order.payment?.installments ? ` · ${order.payment.installments}x` : ''}</dd></div>
        <div><dt>Entrega</dt><dd>${esc(order.delivery?.label || DELIVERY_METHODS[order.delivery?.method] || '—')}</dd></div>
        ${market ? `<div><dt>Despachar até</dt><dd>${order.shipBy ? dateTime(order.shipBy) : '—'}</dd></div>` : `<div><dt>Rastreio</dt><dd class="mono">${esc(order.trackingCode || '—')}</dd></div>`}
        ${a && market ? `<div class="full-row"><dt>Cidade</dt><dd>${esc([a.city, a.state].filter(Boolean).join('/'))}</dd></div>` : a ? `<div class="full-row"><dt>Endereço</dt><dd>${esc([a.recipient, `${a.street || ''}, ${a.number || ''}${a.complement ? ' ' + a.complement : ''}`, a.district, `${a.city || ''}/${a.state || ''}`, a.cep].filter(Boolean).join(' · '))}</dd></div>` : ''}
      </dl>
      <section class="section"><h3>Produtos</h3><div class="table-wrap"><table class="table compact"><thead><tr><th scope="col">Produto</th><th scope="col" class="num">Quant.</th><th scope="col" class="num">Preço</th></tr></thead>
      <tbody>${order.items.map(i => `<tr><td>${esc(i.name)}<span class="mono sub">${esc([i.sku, i.measure].filter(Boolean).join(' · '))}</span></td><td class="num mono">${num(i.qty)}</td><td class="num mono">${money(i.unitPrice)}</td></tr>`).join('')}</tbody></table></div>
      <dl class="ledger compact-ledger">
        <div><dt>Subtotal</dt><dd class="mono">${money(t.subtotal)}</dd></div>
        ${t.couponDiscount ? `<div><dt>Cupom ${esc(t.coupon || '')}</dt><dd class="mono">− ${money(t.couponDiscount)}</dd></div>` : ''}
        ${t.pixDiscount ? `<div><dt>Desconto Pix</dt><dd class="mono">− ${money(t.pixDiscount)}</dd></div>` : ''}
        <div><dt>Frete</dt><dd class="mono">${money(t.shipping)}</dd></div>
        <div><dt>Total</dt><dd class="mono">${money(t.total)}</dd></div>
      </dl></section>
      ${order.attention ? notice(esc(order.attention), 'warn') : ''}
      ${market ? notice(`Etiqueta, nota e envio são feitos no painel ${market.of}. A situação aqui muda sozinha. A venda só baixa do estoque quando for lançada no sistema da loja (UniPlus).`, 'info') : ''}
      ${order.status === 'aguardando_pagamento' ? notice('O pagamento ainda não foi confirmado. Não separe o pedido antes de aparecer “Pago”.', 'warn') : ''}
      <section class="section"><h3>O que já aconteceu</h3><ul class="timeline">${(order.timeline || []).slice().reverse().map(h => `<li><span class="tl-when">${dateTime(h.at)}</span><span class="tl-what">${statusTag(ORDER_STATUS, h.status)}${h.by ? ` ${esc(h.by)}` : ''}${h.note ? `<q>${esc(h.note)}</q>` : ''}</span></li>`).join('')}</ul></section>`,
      footer: market ? `<a class="btn primary" href="${PANELS[order.channel]}" target="_blank" rel="noopener noreferrer">${icon('external')}<span>Abrir o painel ${market.of}</span></a>` : [...(order.transitions || [])].sort((x, y) => (y.to === 'cancelado') - (x.to === 'cancelado'))
        .map(tr => button(tr.label, { action: 'move', variant: tr.to === 'cancelado' ? 'ghost danger-text' : 'primary', data: { to: tr.to, requires: tr.requires || '', label: tr.label } })).join('')
    });
  },

  changes: {
    place(ctx, el) { ctx.state.place = el.value; ctx.state.status = ''; ctx.rerender(); }
  },

  actions: {
    open(ctx, el) { ctx.navigate(`pedidos/${el.dataset.id}`); },
    status(ctx, el) { ctx.state.status = ctx.state.status === el.dataset.status ? '' : el.dataset.status; ctx.rerender(); },
    async move(ctx, el) {
      const order = ctx.state.current;
      const { to, requires, label } = el.dataset;
      const note = await confirmDialog({
        title: label,
        text: `O pedido ${esc(order.number)} vai ficar como <strong>${esc(ORDER_STATUS[to].label)}</strong>. O cliente vê essa mudança no site.`,
        confirmLabel: label,
        tone: to === 'cancelado' ? 'danger' : 'primary',
        noteLabel: requires === 'tracking' ? 'Código de rastreio' : requires === 'note' ? 'Motivo do cancelamento' : '',
        noteRequired: !!requires
      });
      if (note === null) return;
      await post(`/orders/${encodeURIComponent(order.id)}/move`, { to, trackingCode: requires === 'tracking' ? note : undefined, note: requires === 'note' ? note : undefined });
      toast(`Pedido ${order.number}: ${ORDER_STATUS[to].label}.`);
      await ctx.refresh();
      ctx.refreshBadges();
      ctx.navigate(`pedidos/${order.id}`, { replace: true }); // reabre a ficha com os dados novos
    }
  }
};
export default view;
