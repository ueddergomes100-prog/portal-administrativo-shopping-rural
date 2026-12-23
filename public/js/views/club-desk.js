// Caixa do clube: a janela que fica aberta no computador do caixa.
// O UniPlus é só leitura, então o desconto é dado lá como um desconto comum; aqui o caixa vê quanto dar e toca
// em "Desconto dado", para o app descontar do saldo do cliente.
// O pedido do vendedor com CPF de sócio aparece aqui antes de o cliente chegar: o caixa toca no nome. Não acende
// sozinho porque o mesmo pedido aparece nos três caixas, e o cliente só vai a um. Quem vem direto ao caixa: digita o
// CPF (ou passa o leitor no código do app). Venda aberta com número de caixa, se um dia vier, acende sozinha.
import { get, post } from '../api.js';
import { esc, icon, pageHead, button, notice, tag, toast, confirmDialog, openModal, num } from '../ui.js';
import { brl, centsFrom, reais } from './common.js';
import { formatCpf, onlyDigits, validCpf } from '../../shared/club.js';

const TILL_KEY = 'sr-caixa-numero';
const savedTill = () => { try { return localStorage.getItem(TILL_KEY) || ''; } catch { return ''; } };
const mini = () => document.documentElement.classList.contains('mini');
const time = iso => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
const onlyLooks = user => user.role === 'site'; // consulta; o servidor também recusa o desconto
const isManager = user => ['owner', 'manager'].includes(user.role);
const sameDay = iso => new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) === new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
const first = name => String(name || '').split(' ')[0];

function clear(state) {
  for (const key of ['member', 'saleId', 'purchase', 'typed', 'voucherId', 'cashback', 'touched', 'done', 'missing', 'cpf', 'order']) delete state[key];
}
function choose(state, sale) {
  clear(state);
  Object.assign(state, { member: sale.member, saleId: sale.saleId, order: sale.order, purchase: sale.total ? reais(sale.total) : '' });
}

// Quanto dar de desconto com o que está marcado. Um vale por compra; o cashback entra até o valor que falta pagar.
function calc(state, cashbackMin) {
  const { member } = state;
  const purchase = centsFrom(state.purchase) || 0;
  const canUse = v => purchase > 0 && purchase >= v.minPurchase;
  const cashbackOk = member.cashback > 0 && purchase > 0 && purchase >= cashbackMin;
  if (!state.touched) { // começa com o melhor já marcado; o caixa desmarca se o cliente não quiser usar
    state.voucherId = member.vouchers.filter(canUse).sort((a, b) => b.value - a.value)[0]?.id || '';
    state.cashback = cashbackOk;
  }
  const voucher = member.vouchers.find(v => v.id === state.voucherId && canUse(v)) || null;
  const cashback = state.cashback && cashbackOk ? Math.min(member.cashback, purchase - (voucher?.value || 0)) : 0;
  return { purchase, voucher, cashback, cashbackOk, canUse, discount: (voucher?.value || 0) + cashback };
}

const option = (kind, id, checked, ok, title, detail) => `<label class="desk-opt${ok ? '' : ' is-off'}">
  <input type="checkbox" data-change="desk-pick" data-kind="${kind}" data-id="${esc(id)}"${checked ? ' checked' : ''}${ok ? '' : ' disabled'}>
  <span><strong>${title}</strong><small>${esc(detail)}</small></span></label>`;

function useBox(state, cashbackMin) {
  const { member } = state;
  const c = calc(state, cashbackMin);
  const minText = min => (min > 0 ? `Em compras a partir de ${brl(min)}` : 'Em qualquer compra');
  const options = [
    ...member.vouchers.map(v => option('voucher', v.id, c.voucher?.id === v.id, c.canUse(v), `Vale de ${brl(v.value)}`, minText(v.minPurchase))),
    member.cashback > 0 ? option('cashback', '', c.cashback > 0, c.cashbackOk, `Cashback de ${brl(member.cashback)}`,
      c.cashback > 0 && c.cashback < member.cashback ? `Usa ${brl(c.cashback)} nesta compra` : minText(cashbackMin)) : ''
  ].join('');
  if (!options) return `<p class="desk-nothing">Sem vale nem cashback para usar agora. Esta compra já dá pontos para ${esc(first(member.name))}.</p>`;
  return `<div class="desk-opts" role="group" aria-label="O que o cliente vai usar">${options}</div>
    <div class="desk-total${c.discount ? ' is-on' : ''}" aria-live="polite">${c.discount
      ? `<span>Dê no UniPlus um desconto de</span><strong>${brl(c.discount)}</strong>`
      : `<span>${c.purchase ? 'Nada marcado para esta compra.' : 'Preencha o valor da compra.'}</span>`}</div>
    ${button('Desconto dado', { type: 'submit', variant: 'primary big block', icon: 'check', disabled: !c.discount })}`;
}

function lookPanel({ state, data }) {
  const { member } = state;
  const has = [...member.vouchers.map(v => `vale de ${brl(v.value)}`), ...(member.cashback > 0 ? [`cashback de ${brl(member.cashback)}`] : [])];
  return `<section class="panel desk is-lit">
    <div class="desk-who"><h2>${esc(member.name)}</h2>
      ${button('Outro cliente', { action: 'desk-next', variant: 'ghost small' })}
      <p>É do clube · <span>CPF ${esc(member.cpf)}</span> · <span>${num(member.points)} pontos</span></p></div>
    <p class="desk-nothing">${has.length ? `Tem para usar: ${has.join(', ')}.` : 'Sem vale nem cashback para usar agora.'}</p>
    <div class="desk-foot">${notice('Seu acesso é só para consulta. Quem dá o desconto é o caixa, o gerente ou o dono.', 'info')}</div>
  </section>`;
}

function memberPanel(ctx) {
  if (onlyLooks(ctx.user)) return lookPanel(ctx);
  const { state, data, user } = ctx;
  const { member } = state;
  if (state.done) return `<section class="panel desk is-done" aria-live="polite">
    <span class="desk-mark" aria-hidden="true">${icon('check')}</span>
    <h2>${brl(state.done.discount)} descontado do saldo de ${esc(first(state.done.memberName))}</h2>
    <p>Confira se o desconto entrou na venda do UniPlus.</p>
    <div class="desk-actions">${button('Próximo cliente', { action: 'desk-next', variant: 'primary big' })}${button('Desfazer', { action: 'desk-undo', variant: 'ghost', data: { id: state.done.id } })}</div>
  </section>`;
  return `<section class="panel desk is-lit">
    <div class="desk-who"><h2>${esc(member.name)}</h2>
      ${button('Outro cliente', { action: 'desk-next', variant: 'ghost small' })}
      <p>É do clube · <span>CPF ${esc(member.cpf)}</span> · <span>${num(member.points)} pontos</span></p></div>
    <form data-form="desk-use" novalidate>
      <div class="field desk-money"><label for="desk-purchase">Valor da compra</label>
        <div class="money-in"><span aria-hidden="true">R$</span><input id="desk-purchase" inputmode="decimal" autocomplete="off" data-input="desk-purchase" value="${esc(state.purchase || '')}"></div></div>
      <div data-use-box>${useBox(state, data.cashbackMinPurchase)}</div>
      <div class="form-error" aria-live="polite"></div>
    </form>
    ${!isManager(user) ? '' : `<div class="desk-foot">${button('Cliente esqueceu a senha do app', { action: 'desk-password', variant: 'ghost small', icon: 'lock' })}</div>`}
  </section>`;
}

function findPanel(ctx) {
  const { state, data } = ctx;
  return `<section class="panel desk">
    ${data.enabled ? '' : notice('O clube ainda não abriu. Ninguém consegue se cadastrar até o dono abrir em <strong>Regras do clube</strong>.', 'warn')}
    <form data-form="desk-find" novalidate>
      <div class="field"><label for="desk-cpf">CPF do cliente</label>
        <input id="desk-cpf" class="desk-cpf" inputmode="numeric" autocomplete="off" maxlength="14" data-input="desk-cpf" value="${esc(state.cpf || '')}">
        <small class="hint">Digite o CPF ou passe o leitor no código do app do cliente.</small></div>
      <div class="form-error" aria-live="polite">${state.missing ? notice('Este CPF ainda não é do clube. O cliente se cadastra pelo app <strong>Clube Shopping Rural</strong>.', 'info') : ''}</div>
      ${button('Procurar', { type: 'submit', variant: 'primary big block', icon: 'search' })}
    </form>
  </section>`;
}

function tills(ctx) {
  const waiting = ctx.data.open.filter(o => !o.done && o.saleId !== ctx.state.saleId);
  if (!waiting.length) return '';
  const balance = m => m.cashback + m.vouchers.reduce((sum, v) => sum + v.value, 0);
  const detail = o => (o.order ? `Pedido ${esc(o.order)}${o.total ? ` · ${brl(o.total)}` : ''}` : o.pdv ? `Caixa ${esc(o.pdv)}` : '');
  return `<div class="desk-tills"><p>${ctx.state.member ? 'Outros sócios na loja' : 'Sócios na loja agora. Toque no nome quando ele chegar no caixa.'}</p>${waiting.map(o => `<button type="button" class="desk-till" data-action="desk-open" data-id="${esc(o.saleId)}">
    <span><strong>${esc(o.member.name)}</strong>${detail(o) ? `<small>${detail(o)}</small>` : ''}</span>${balance(o.member) ? tag(`Tem ${brl(balance(o.member))}`, 'ok') : ''}</button>`).join('')}</div>`;
}

const useTag = u => (u.undone ? tag('Desfeito', 'muted') : !u.checked ? '' : u.checked.ok ? tag('Conferido na venda', 'ok') : tag(u.checked.discount ? `Na venda saiu ${brl(u.checked.discount)}` : 'Na venda saiu sem desconto', 'danger'));

function usesPanel({ data, user }) {
  const manager = isManager(user);
  return `<section class="panel desk-uses"><div class="panel-head"><h2>${manager ? 'Últimos descontos' : 'Descontos de hoje'}</h2></div>
    ${data.uses.length ? `<ul>${data.uses.map(u => `<li${u.undone ? ' class="is-undone"' : ''}>
      <span class="desk-use-main"><strong>${esc(u.memberName)}</strong><small>${sameDay(u.at) ? '' : `${esc(new Date(u.at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' }))} às `}${esc(time(u.at))}${u.by ? ` · ${esc(u.by)}` : ''}</small>${useTag(u)}</span>
      <span class="desk-use-side"><b>${brl(u.discount)}</b>${u.undone || u.checked?.ok || onlyLooks(user) ? '' : button('Desfazer', { action: 'desk-undo', variant: 'ghost small', data: { id: u.id } })}</span></li>`).join('')}</ul>`
      : `<p class="muted">${manager ? 'Nenhum desconto do clube ainda.' : 'Nenhum desconto do clube hoje.'}</p>`}
  </section>`;
}

const redrawUse = ctx => { document.querySelector('[data-use-box]').innerHTML = useBox(ctx.state, ctx.data.cashbackMinPurchase); };

async function find(ctx) {
  const { state } = ctx;
  if (!validCpf(state.cpf)) throw new Error('Confira o CPF: tem algum número errado.');
  const cpf = state.cpf;
  const { member } = await post('/club/desk/find', { cpf: onlyDigits(cpf) });
  if (state.cpf !== cpf) return; // já digitaram outro
  if (member) { clear(state); state.member = member; } else state.missing = true;
  ctx.rerender();
  document.getElementById(member ? 'desk-purchase' : 'desk-cpf')?.focus();
}

export default {
  id: 'caixa',
  title: 'Caixa do clube',
  icon: 'till',
  roles: ['owner', 'manager', 'cashier', 'site'],

  async load({ state }) {
    const data = await get('/club/desk/now');
    const mine = state.saleId ? data.open.find(o => o.saleId === state.saleId) : null;
    if (state.saleId && !mine && !state.order) clear(state); // a venda fechou: volta a esperar (o pedido fica até o caixa dizer "próximo")
    if (mine && !state.done && !state.typed && mine.total) state.purchase = reais(mine.total);
    if (!state.member && !state.done && !state.cpf) {
      const waiting = data.open.filter(o => !o.order && !o.done && o.saleId !== state.skip);
      const till = savedTill();
      const next = waiting.find(o => till && o.pdv === till) || (waiting.length === 1 && !till ? waiting[0] : null);
      if (next) choose(state, next);
    }
    // O nome aparece no título da janela: dá para ver até com ela minimizada.
    document.title = state.member && !state.done ? `${first(state.member.name)} é do clube` : data.open.some(o => !o.done) ? `Sócio na loja (${data.open.filter(o => !o.done).length})` : 'Caixa do clube';
    return data;
  },

  render(ctx) {
    const front = mini() ? '' : button('Deixar sempre na frente', { action: 'desk-window', icon: 'external' });
    return `${pageHead({ title: 'Caixa do clube', lead: 'Veja se o cliente é do clube e quanto ele tem para usar.', actions: front })}
    <div class="desk-grid"><div>${ctx.state.member || ctx.state.done ? memberPanel(ctx) + tills(ctx) : tills(ctx) + findPanel(ctx)}</div>${usesPanel(ctx)}</div>`;
  },

  enter({ state }) { if (!state.member) document.getElementById('desk-cpf')?.focus({ preventScroll: true }); },

  inputs: {
    'desk-cpf'(ctx, el) {
      const cpf = formatCpf(el.value);
      el.value = cpf;
      if (ctx.state.cpf === cpf) return;
      ctx.state.cpf = cpf;
      ctx.state.missing = false;
      el.form.querySelector('.form-error').innerHTML = '';
      if (validCpf(cpf)) el.form.requestSubmit(); // completou o CPF: procura sozinho
    },
    'desk-purchase'(ctx, el) {
      ctx.state.purchase = el.value;
      ctx.state.typed = true;
      redrawUse(ctx);
    }
  },

  changes: {
    'desk-pick'(ctx, el) {
      const { state } = ctx;
      state.touched = true;
      if (el.dataset.kind === 'voucher') state.voucherId = el.checked ? el.dataset.id : '';
      else state.cashback = el.checked;
      redrawUse(ctx);
      document.querySelector(`[data-use-box] [data-kind="${el.dataset.kind}"][data-id="${CSS.escape(el.dataset.id)}"]`)?.focus();
    }
  },

  forms: {
    'desk-find': ctx => find(ctx),
    async 'desk-use'(ctx) {
      const { state, data } = ctx;
      const c = calc(state, data.cashbackMinPurchase);
      if (!c.discount) throw new Error('Preencha o valor da compra e marque o que o cliente vai usar.');
      const { use } = await post('/club/desk/use', { memberId: state.member.id, purchase: c.purchase, voucherId: c.voucher?.id || '', cashback: c.cashback, saleId: state.saleId || '' });
      state.done = use;
      await ctx.refresh();
      document.querySelector('[data-action=desk-next]')?.focus();
    }
  },

  actions: {
    async 'desk-next'(ctx) {
      ctx.state.skip = ctx.state.saleId; // não acende de novo sozinha; continua na lista "no caixa agora"
      clear(ctx.state);
      ctx.rerender();
      document.getElementById('desk-cpf')?.focus();
    },
    'desk-open'(ctx, el) {
      const sale = ctx.data.open.find(o => o.saleId === el.dataset.id);
      if (!sale) return ctx.refresh();
      // Este computador é o do caixa escolhido: da próxima vez ele acende sozinho.
      if (sale.pdv) try { localStorage.setItem(TILL_KEY, sale.pdv); } catch { /* sem armazenamento: escolhe toda vez */ }
      choose(ctx.state, sale);
      ctx.rerender();
    },
    async 'desk-undo'(ctx, el) {
      const use = ctx.data.uses.find(u => u.id === el.dataset.id) || ctx.state.done;
      const ok = await confirmDialog({ title: 'Desfazer este desconto?', text: `${brl(use.discount)} volta para o saldo de ${esc(use.memberName)}. Tire também o desconto da venda no UniPlus.`, confirmLabel: 'Desfazer' });
      if (ok === null) return;
      await post(`/club/desk/uses/${encodeURIComponent(use.id)}/undo`, {});
      if (ctx.state.done?.id === use.id) clear(ctx.state);
      toast('Desfeito. O saldo voltou para o cliente.');
      await ctx.refresh();
    },
    async 'desk-password'(ctx) {
      const { member } = ctx.state;
      const ok = await confirmDialog({ title: `Criar uma senha provisória para ${esc(member.name)}?`, text: 'Peça um documento com foto e confira o nome e o CPF. A senha antiga para de funcionar.', confirmLabel: 'Conferi, criar senha' });
      if (ok === null) return;
      const { password } = await post(`/club/desk/members/${encodeURIComponent(member.id)}/password`, {});
      openModal({
        title: 'Senha provisória',
        body: `<p>Passe esta senha para o cliente. Ao entrar no app, ele cria uma nova.</p><p class="desk-code">${esc(password)}</p><p class="hint">Ela só aparece agora.</p>`,
        footer: '<button type="button" class="btn primary" data-action="close-layer">Pronto</button>'
      });
    },
    async 'desk-window'() {
      const url = `${location.origin}/?mini=1#/caixa`;
      // Chrome e Edge no computador: janela que fica por cima do UniPlus. Nos outros, uma janela pequena comum.
      if (!window.documentPictureInPicture) {
        if (!window.open(url, 'clube-caixa', 'popup,width=440,height=700')) throw new Error('O navegador bloqueou a janela. Libere as janelas deste site e tente de novo.');
        return;
      }
      const win = await window.documentPictureInPicture.requestWindow({ width: 430, height: 680 });
      win.document.title = 'Caixa do clube';
      win.document.body.style.margin = '0';
      const frame = win.document.createElement('iframe');
      Object.assign(frame.style, { border: '0', width: '100%', height: '100vh', display: 'block' });
      frame.title = 'Caixa do clube';
      frame.src = url;
      win.document.body.append(frame);
      toast('Pronto. Deixe esta aba do portal aberta: se ela fechar, a janela fecha junto.', 'info');
    }
  }
};
