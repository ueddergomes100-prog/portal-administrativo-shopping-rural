// Regras do clube: pontos, vales, cashback e preço de sócio do app Clube Shopping Rural. Só o dono muda.
// Enquanto a pessoa mexe, a tela (DOM) é a fonte da verdade; `readForm` lê tudo na hora de salvar.
// Na tela tudo é em reais; o servidor recebe centavos.
import { get, api } from '../api.js';
import { esc, icon, pageHead, button, iconButton, notice, tag, toast, confirmDialog, num, relative } from '../ui.js';
import { brl, centsFrom, reais } from './common.js';
import { OFFER_GROUPS } from '../../shared/club.js';

const pct = n => `${n.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;
const decimal = text => { const n = Number(String(text ?? '').trim().replace(',', '.')); return Number.isFinite(n) ? n : 0; };
const whole = text => Math.round(Number(String(text ?? '').replace(/\D/g, '')) || 0);
const inDays = n => new Date(Date.now() + n * 86400_000).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const newId = prefix => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

let seq = 0;
const moneyField = (label, key, value, hint = '') => {
  const id = `club-${++seq}`;
  return `<div class="field"><label for="${id}">${esc(label)}</label><div class="money-in"><span aria-hidden="true">R$</span><input id="${id}" inputmode="decimal" autocomplete="off" data-k="${key}" data-input="club" value="${esc(value)}"></div>${hint ? `<small class="hint">${esc(hint)}</small>` : ''}</div>`;
};
const plainField = (label, key, value, { hint = '', type = 'text' } = {}) => {
  const id = `club-${++seq}`;
  return `<div class="field"><label for="${id}">${esc(label)}</label><input id="${id}" type="${type}"${type === 'text' ? ' inputmode="decimal" autocomplete="off"' : ''} data-k="${key}" data-input="club" value="${esc(value)}">${hint ? `<small class="hint">${esc(hint)}</small>` : ''}</div>`;
};

const rewardRow = r => `<li class="club-row" data-reward="${esc(r.id)}">
  <div class="club-fields three">
    ${moneyField('Desconto', 'value', r.value ? reais(r.value) : '')}
    ${plainField('Custa em pontos', 'cost', r.cost ? num(r.cost) : '')}
    ${moneyField('Vale em compras a partir de', 'minPurchase', r.minPurchase ? reais(r.minPurchase) : '')}
  </div>
  ${iconButton('Tirar este vale', 'trash', { action: 'reward-remove' })}
  <p class="club-say" data-say></p>
</li>`;

const offerRow = (o, storePrice) => `<li class="club-row" data-offer="${esc(o.id)}" data-sku="${esc(o.sku)}" data-name="${esc(o.name)}" data-photo="${esc(o.photo || '')}" data-price="${storePrice || o.price}">
  <div class="club-product">${o.photo ? `<img src="${esc(o.photo)}" alt="" loading="lazy">` : `<span class="club-nophoto">${icon('image')}</span>`}
    <div><strong>${esc(o.name)}</strong><small>Código ${esc(o.sku)} · na loja ${brl(storePrice || o.price)}</small></div></div>
  ${iconButton(`Tirar ${o.name}`, 'trash', { action: 'offer-remove' })}
  <div class="club-fields four">
    ${moneyField('Preço de sócio', 'clubPrice', o.clubPrice ? reais(o.clubPrice) : '')}
    ${plainField('Começa', 'from', o.from || '', { type: 'date' })}
    ${plainField('Último dia', 'until', o.until || '', { type: 'date' })}
    ${plainField('Máximo por compra', 'maxQty', o.maxQty || 5)}
  </div>
  <fieldset class="club-groups"><legend>Aparece no app em</legend>${Object.entries(OFFER_GROUPS).map(([key, label]) => `<label class="chip"><input type="radio" name="grupo-${esc(o.id)}" data-input="club" value="${key}"${o.group === key ? ' checked' : ''}><span>${esc(label)}</span></label>`).join('')}</fieldset>
  <p class="club-say" data-say></p>
</li>`;

const pick = (root, key) => root.querySelector(`[data-k="${key}"]`)?.value ?? '';
function readForm(form) {
  return {
    pointsPerReal: decimal(pick(form, 'pointsPerReal')),
    rewardDays: whole(pick(form, 'rewardDays')),
    cashbackMinPurchase: centsFrom(pick(form, 'cashbackMinPurchase')) || 0,
    receiptDays: whole(pick(form, 'receiptDays')),
    receiptsPerMonth: whole(pick(form, 'receiptsPerMonth')),
    rewards: [...form.querySelectorAll('[data-reward]')].map(row => ({
      id: row.dataset.reward, value: centsFrom(pick(row, 'value')) || 0, cost: whole(pick(row, 'cost')), minPurchase: centsFrom(pick(row, 'minPurchase')) || 0
    })),
    offers: [...form.querySelectorAll('[data-offer]')].map(row => ({
      id: row.dataset.offer, sku: row.dataset.sku, name: row.dataset.name, photo: row.dataset.photo, price: Number(row.dataset.price),
      group: row.querySelector('input[type=radio]:checked')?.value || '',
      clubPrice: centsFrom(pick(row, 'clubPrice')) || 0, from: pick(row, 'from'), until: pick(row, 'until'), maxQty: whole(pick(row, 'maxQty'))
    }))
  };
}

// Diz em português o que cada número significa. É aqui que o dono percebe um zero a mais.
function explain(form) {
  const rules = readForm(form);
  const per100 = Math.floor(100 * rules.pointsPerReal);
  form.querySelector('[data-say-points]').textContent = rules.pointsPerReal > 0 ? `Uma compra de R$ 100,00 dá ${num(per100)} pontos.` : 'Informe quantos pontos vale cada R$ 1,00.';
  form.querySelector('[data-say-cashback]').textContent = rules.cashbackMinPurchase ? `O cliente só usa o cashback em compras de ${brl(rules.cashbackMinPurchase)} ou mais.` : 'O cliente pode usar o cashback em qualquer compra.';
  form.querySelector('[data-say-receipts]').textContent = !rules.receiptDays ? 'Desligado: quem esquecer de falar o CPF perde os pontos da compra.'
    : `O cliente tem ${rules.receiptDays} ${rules.receiptDays === 1 ? 'dia' : 'dias'} para lançar a nota no app, até ${rules.receiptsPerMonth} por mês. Só vale nota sem CPF, uma vez cada.`;
  rules.rewards.forEach((r, i) => {
    const row = form.querySelectorAll('[data-reward]')[i], say = row.querySelector('[data-say]');
    const spend = rules.pointsPerReal > 0 ? (r.cost / rules.pointsPerReal) * 100 : 0;
    const wrong = !r.value || !r.cost ? 'Preencha o desconto e os pontos.' : r.minPurchase < r.value ? 'A compra mínima não pode ser menor que o desconto.' : '';
    say.classList.toggle('is-wrong', !!wrong);
    say.textContent = wrong || (spend ? `O cliente compra ${brl(spend)} para ganhar ${brl(r.value)}: a loja devolve ${pct((r.value / spend) * 100)}.` : '');
  });
  rules.offers.forEach((o, i) => {
    const row = form.querySelectorAll('[data-offer]')[i], say = row.querySelector('[data-say]');
    const wrong = !o.clubPrice ? 'Preencha o preço de sócio.' : o.clubPrice >= o.price ? 'O preço de sócio precisa ser menor que o da loja.' : !o.until ? 'Escolha o último dia.' : !o.group ? 'Escolha onde aparece no app.' : '';
    say.classList.toggle('is-wrong', !!wrong);
    say.textContent = wrong || `O sócio paga ${brl(o.price)} no caixa e recebe ${brl(o.price - o.clubPrice)} de cashback por unidade${o.until < inDays(0) ? '. Esta oferta já acabou' : ''}.`;
  });
  form.querySelector('[data-no-rewards]').hidden = rules.rewards.length > 0;
  form.querySelector('[data-no-offers]').hidden = rules.offers.length > 0;
  return rules;
}
const touched = form => { form.dataset.unsaved = '1'; form.querySelector('[data-save-note]').textContent = 'Você mudou algo e ainda não salvou.'; explain(form); };

// Volta do servidor: a tela passa a mostrar o que ficou salvo.
async function save(ctx, form, enabled) {
  const rules = readForm(form);
  await api('/settings/club', { method: 'PUT', body: { ...rules, enabled } });
  delete form.dataset.unsaved;
  await ctx.refresh();
  explain(document.getElementById('clubForm'));
}

export default {
  id: 'clube',
  title: 'Regras do clube',
  icon: 'gift',
  roles: ['owner', 'manager'],

  load: () => get('/settings/club'),
  enter() { explain(document.getElementById('clubForm')); },

  render({ user, data }) {
    const owner = user.role === 'owner';
    const { rules, prices, saved, members, salesAt } = data;
    const stale = rules.offers.filter(o => prices[o.sku] && Math.round(prices[o.sku] * 100) !== o.price);
    return `${pageHead({ title: 'Regras do clube', lead: 'Quanto o cliente ganha e como ele usa no app Clube Shopping Rural.' })}
    <form id="clubForm" class="club-form" data-form="club" novalidate>
      <section class="panel club-state">
        <div><div class="club-state-head"><h2>${rules.enabled ? 'O clube está aberto' : 'O clube está fechado'}</h2>${tag(rules.enabled ? 'Aberto' : 'Fechado', rules.enabled ? 'ok' : 'neutral')}</div>
          <p>${rules.enabled ? `${num(members)} ${members === 1 ? 'cliente cadastrado' : 'clientes cadastrados'}.` : 'Ninguém consegue se cadastrar no app até você abrir.'}
          ${salesAt ? `Última notícia das vendas da loja: ${esc(relative(salesAt))}.` : 'As vendas da loja ainda não chegam ao portal, então as compras não dão pontos.'}</p></div>
        ${owner ? button(rules.enabled ? 'Fechar o clube' : 'Abrir o clube', { action: rules.enabled ? 'club-close' : 'club-open', variant: rules.enabled ? 'ghost' : '' }) : ''}
      </section>
      ${!owner ? notice('Só o dono muda as regras do clube. Você pode consultar.', 'info') : saved ? '' : notice('<strong>Estes números são só um exemplo para começar.</strong> Troque pelos da loja e toque em “Salvar regras”.', 'warn')}
      ${stale.length ? notice(`O preço da loja mudou em ${stale.length === 1 ? 'uma oferta' : `${stale.length} ofertas`}: ${stale.map(o => esc(o.name)).join(', ')}. Confira o preço de sócio.`, 'warn') : ''}
      <fieldset class="club-all"${owner ? '' : ' disabled'}>
        <section class="panel"><div class="panel-head"><h2>Pontos</h2></div>
          <div class="club-fields two">${plainField('Pontos a cada R$ 1,00 em compras', 'pointsPerReal', String(rules.pointsPerReal).replace('.', ','))}</div>
          <p class="club-say" data-say-points></p></section>

        <section class="panel"><div class="panel-head"><h2>Vales que o cliente troca por pontos</h2></div>
          <ul class="club-list" data-rewards>${rules.rewards.map(rewardRow).join('')}</ul>
          <p class="muted" data-no-rewards hidden>Nenhum vale. Sem vales, os pontos não servem para nada no app.</p>
          ${owner ? button('Adicionar vale', { action: 'reward-add', icon: 'plus' }) : ''}
          <div class="club-fields two club-gap">${plainField('Dias para usar o vale depois da troca', 'rewardDays', rules.rewardDays)}</div></section>

        <section class="panel"><div class="panel-head"><h2>Cashback</h2></div>
          <div class="club-fields two">${moneyField('Compra mínima para usar o cashback', 'cashbackMinPurchase', rules.cashbackMinPurchase ? reais(rules.cashbackMinPurchase) : '0,00')}</div>
          <p class="club-say" data-say-cashback></p></section>

        <section class="panel"><div class="panel-head"><h2>Quem esqueceu de falar o CPF</h2></div>
          <p class="club-intro">O cliente lê o QR code da nota no app e a compra vira pontos.</p>
          <div class="club-fields two">${plainField('Dias para lançar a nota', 'receiptDays', rules.receiptDays, { hint: 'Coloque 0 para desligar.' })}
            ${plainField('Notas por cliente a cada 30 dias', 'receiptsPerMonth', rules.receiptsPerMonth)}</div>
          <p class="club-say" data-say-receipts></p></section>

        <section class="panel"><div class="panel-head"><h2>Preço de sócio</h2></div>
          <p class="club-intro">O cliente paga o preço da loja no caixa. A diferença volta para ele como cashback no app.</p>
          <ul class="club-list" data-offers>${rules.offers.map(o => offerRow(o, prices[o.sku] ? Math.round(prices[o.sku] * 100) : 0)).join('')}</ul>
          <p class="muted" data-no-offers hidden>Nenhum produto com preço de sócio.</p>
          ${owner ? `<div class="field club-find"><label for="club-find">Adicionar produto</label><input id="club-find" type="search" autocomplete="off" data-input="club-find"><small class="hint">Procure pelo nome ou pelo código do UniPlus.</small></div>
          <ul class="picker-results" data-found></ul>` : ''}</section>
      </fieldset>
      ${owner ? `<div class="send-bar"><span data-save-note>${saved ? 'Tudo salvo.' : 'As regras ainda não foram salvas.'}</span><div class="form-error" aria-live="polite"></div>${button('Salvar regras', { type: 'submit', variant: 'primary', icon: 'check' })}</div>` : ''}
    </form>`;
  },

  inputs: {
    club: (ctx, el) => touched(el.form),
    'club-find'(ctx, el) {
      clearTimeout(ctx.state.timer);
      const out = el.form.querySelector('[data-found]'), text = el.value.trim();
      if (text.length < 2) { out.innerHTML = ''; return; }
      ctx.state.timer = setTimeout(async () => {
        try {
          const { data: items } = await get(`/products?search=${encodeURIComponent(text)}&pageSize=8`);
          if (el.value.trim() !== text) return;
          const used = new Set([...el.form.querySelectorAll('[data-offer]')].map(r => r.dataset.sku));
          out.innerHTML = items.length ? items.map(p => `<li><button type="button" class="picker-option" data-action="offer-add" data-sku="${esc(p.sku)}" data-name="${esc(p.name)}" data-price="${Math.round(p.basePrice * 100)}"${used.has(String(p.sku)) ? ' disabled' : ''}><strong>${esc(p.name)}</strong><span class="mono">Código ${esc(p.sku)} · ${brl(Math.round(p.basePrice * 100))}${used.has(String(p.sku)) ? ' · já está na lista' : ''}</span></button></li>`).join('') : '<li class="picker-none">Nenhum produto com esse nome ou código.</li>';
        } catch (error) { out.innerHTML = `<li class="picker-none">${esc(error.message)}</li>`; }
      }, 250);
    }
  },

  forms: {
    async club(ctx, _data, form) {
      await save(ctx, form, ctx.data.rules.enabled);
      toast('Regras do clube salvas.');
    }
  },

  actions: {
    'reward-add'(ctx, el) {
      const form = el.form;
      form.querySelector('[data-rewards]').insertAdjacentHTML('beforeend', rewardRow({ id: newId('vale') }));
      touched(form);
      form.querySelector('[data-rewards] > li:last-child input').focus();
    },
    'reward-remove'(ctx, el) { const form = el.form; el.closest('li').remove(); touched(form); },
    'offer-remove'(ctx, el) { const form = el.form; el.closest('li').remove(); touched(form); },
    'offer-add'(ctx, el) {
      const form = el.form, { sku, name, price } = el.dataset;
      form.querySelector('[data-offers]').insertAdjacentHTML('beforeend', offerRow({ id: newId('oferta'), sku, name, photo: '', price: Number(price), group: '', maxQty: 5, from: inDays(0), until: '' }));
      form.querySelector('[data-found]').innerHTML = '';
      form.querySelector('#club-find').value = '';
      touched(form);
      form.querySelector('[data-offers] > li:last-child input').focus();
    },
    async 'club-open'(ctx, el) {
      const form = el.form, rules = readForm(form);
      const ok = await confirmDialog({
        title: 'Abrir o clube?',
        text: `Os clientes passam a se cadastrar no app com as regras desta tela: ${num(Math.floor(100 * rules.pointsPerReal))} pontos a cada R$ 100,00 e ${rules.rewards.length} ${rules.rewards.length === 1 ? 'vale' : 'vales'}.${ctx.data.salesAt ? '' : ' <strong>Atenção:</strong> as vendas da loja ainda não chegam ao portal, então as compras não vão dar pontos.'}`,
        confirmLabel: 'Salvar e abrir'
      });
      if (ok === null) return;
      await save(ctx, form, true);
      toast('O clube está aberto.');
    },
    async 'club-close'(ctx, el) {
      const form = el.form;
      const ok = await confirmDialog({ title: 'Fechar o clube?', text: 'Ninguém novo consegue se cadastrar. Quem já é sócio continua com os pontos, os vales e o cashback.', confirmLabel: 'Fechar o clube' });
      if (ok === null) return;
      await save(ctx, form, false);
      toast('O clube está fechado para novos cadastros.');
    }
  }
};
