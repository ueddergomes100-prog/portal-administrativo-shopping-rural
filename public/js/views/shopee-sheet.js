// Planilha da Shopee: tudo que foi marcado para a Shopee cai aqui sozinho. A pessoa baixa a planilha
// pronta, sobe no painel da Shopee e confirma. Some daqui o que já está à venda lá.
import { get, post } from '../api.js';
import { esc, icon, tag, money, num, dateTime, pageHead, empty, notice, button, toast, confirmDialog } from '../ui.js';
import { QUEUE_STAGES } from '../../shared/domain.js';

const BOX = [['weightKg', 'Peso (kg)', '0.001'], ['heightCm', 'Altura', '0.1'], ['widthCm', 'Largura', '0.1'], ['lengthCm', 'Comprimento', '0.1']];
const products = n => (n === 1 ? '1 produto' : `${num(n)} produtos`);
const ofGroup = (ctx, group) => ctx.data.items.filter(i => i.group === group && !ctx.state.fixBox.has(i.id));
const pickedOf = (ctx, group) => ofGroup(ctx, group).filter(i => !ctx.state.off.has(i.id)).map(i => i.id);

const thumb = i => `<span class="sheet-thumb">${/^https:\/\//.test(i.photo) ? `<img src="${esc(i.photo)}" alt="" loading="lazy" decoding="async">` : icon('image')}</span>`;

const dec = n => Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const parcel = i => `${i.photos === 1 ? '1 foto' : `${num(i.photos)} fotos`} · ${dec(i.box.weightKg)} kg · caixa ${[i.box.heightCm, i.box.widthCm, i.box.lengthCm].map(dec).join(' × ')} cm`;
// Na lista de medidas: o que falta, o que a IA estimou e o que a pessoa quis corrigir.
const toMeasure = ctx => ctx.data.items.filter(i => i.group === 'box' || (['ready', 'sent'].includes(i.group) && ctx.state.fixBox.has(i.id)));

// Linha para marcar (já vem marcada: o normal é levar tudo).
function pickRow(i, state, can) {
  return `<li class="sheet-item"><label class="sheet-row">
    <input type="checkbox" data-change="sheet-pick" value="${esc(i.id)}"${state.off.has(i.id) ? '' : ' checked'}>
    ${thumb(i)}
    <span class="sheet-text"><strong>${esc(i.name)}</strong>
      <small><span class="mono">${money(i.price)}</span> · ${num(i.stock)} em estoque${i.sheetAt ? ` · baixado em ${dateTime(i.sheetAt)}` : ''}</small>
      <small>${parcel(i)}</small>
      ${i.priceChanged ? tag('O preço mudou depois de baixar', 'warn') : ''}${i.alerts.map(text => `<span class="sheet-alert">${icon('alert')}${esc(text)}</span>`).join('')}
    </span>
  </label>${can ? button('Corrigir medidas', { action: 'sheet-fix-box', variant: 'ghost small', data: { id: i.id } }) : ''}</li>`;
}

function pickSection(ctx, { group, title, hint, actions }) {
  const list = ofGroup(ctx, group);
  if (!list.length) return '';
  const all = list.every(i => !ctx.state.off.has(i.id));
  return `<section class="panel" aria-labelledby="sheet-${group}">
    <div class="sheet-head"><h2 id="sheet-${group}">${title} <span class="board-count">${num(list.length)}</span></h2>
      ${list.length > 1 ? button(all ? 'Desmarcar todos' : 'Marcar todos', { action: 'sheet-all', variant: 'ghost small', data: { group } }) : ''}</div>
    <p class="hint">${hint}</p>
    ${actions ? `<div class="sheet-actions">${actions}</div>` : ''}
    <ul class="sheet-list">${list.map(i => pickRow(i, ctx.state, ctx.data.canUse)).join('')}</ul>
  </section>`;
}

const boxValue = (state, i, key) => state.box[i.id]?.[key] ?? i.box[key] ?? '';
const boxChanged = (state, i) => BOX.some(([key]) => String(boxValue(state, i, key)) !== String(i.box[key] ?? ''));
// Barra presa na tela: mexe em quantos quiser e salva tudo de uma vez.
function saveBar(ctx) {
  const list = toMeasure(ctx);
  const changed = list.filter(i => boxChanged(ctx.state, i)).length;
  return `<span role="status">${changed ? `Você mudou <strong>${products(changed)}</strong>` : 'Mude o que precisar e salve tudo de uma vez'}</span>
    ${changed && changed < list.length ? button(`Salvar só os que mudei (${num(changed)})`, { action: 'sheet-boxes', variant: 'ghost', data: { only: 'changed' } }) : ''}
    ${button(`Salvar todos (${num(list.length)})`, { action: 'sheet-boxes', icon: 'check', variant: 'primary' })}`;
}

const view = {
  id: 'planilha-shopee',
  title: 'Planilha da Shopee',
  icon: 'download',
  roles: ['owner', 'manager', 'site'],

  load: () => get('/shopee/sheet'),

  render(ctx) {
    const { data, state } = ctx;
    state.off ??= new Set(); // desmarcados
    state.seen ??= new Set(); // com aviso, começa desmarcado: só vai se a pessoa quiser
    data.items.filter(i => i.group === 'ready' && i.alerts.length && !state.seen.has(i.id)).forEach(i => { state.seen.add(i.id); state.off.add(i.id); });
    state.fixBox ??= new Set(); // medidas que a pessoa quis corrigir
    state.box ??= {};        // peso e medidas ainda não salvos (a tela se atualiza sozinha)
    const head = pageHead({
      title: 'Planilha da Shopee',
      lead: 'Todo produto marcado para a Shopee entra aqui sozinho. Baixe a planilha, suba no painel da Shopee e confirme.'
    });
    if (data.linked) return `${head}${notice('A loja da Shopee está ligada ao portal: não precisa mais da planilha. Em <a href="#/fila">Anúncios</a>, toque em “Colocar à venda na Shopee”.')}`;
    if (!data.items.length) {
      return `${head}<section class="panel">${empty({ title: 'Nada esperando para ir para a Shopee', text: 'Quando um produto for marcado para vender na Shopee, ele aparece aqui.', ic: 'check' })}</section>`;
    }
    const ready = pickedOf(ctx, 'ready').length;
    const sent = pickedOf(ctx, 'sent').length;
    const box = toMeasure(ctx);
    const fix = ofGroup(ctx, 'fix');
    const preparing = ofGroup(ctx, 'preparing');
    const can = data.canUse;
    return `${head}
      ${can ? '' : notice('Quem baixa a planilha e sobe na Shopee é a pessoa de Vendas na internet. Aqui você acompanha.')}
      ${pickSection(ctx, {
        group: 'ready', title: 'Prontos para subir',
        hint: 'Já têm tudo que a planilha exige. Os que têm aviso ficam desmarcados: confira antes de levar.',
        actions: can ? button(`Baixar planilha (${num(ready)})`, { action: 'sheet-download', icon: 'download', variant: 'primary', data: { group: 'ready' }, disabled: !ready }) : ''
      })}
      ${box.length ? `<section class="panel" aria-labelledby="sheet-box">
        <div class="sheet-head"><h2 id="sheet-box">Conferir peso e medidas <span class="board-count">${num(box.length)}</span></h2></div>
        <p class="hint">A Shopee cobra o frete pela embalagem. Preencha o que falta e confira com a balança e a fita o que a IA estimou. Medidas em <strong>centímetros</strong>.</p>
        <ul class="sheet-list">${box.map(i => `<li class="sheet-box" data-box="${esc(i.id)}">
          <div class="sheet-box-name">${thumb(i)}<span class="sheet-text"><strong>${esc(i.name)}</strong>${i.boxEstimated ? tag('Estimado pela IA: confira', 'warn') : ''}</span></div>
          <div class="box-grid">${BOX.map(([key, label, step]) => `<div class="field"><label for="b-${esc(i.id)}-${key}">${label}</label><input id="b-${esc(i.id)}-${key}" type="number" inputmode="decimal" min="0" step="${step}" data-input="sheetBox" data-k="${key}" value="${esc(boxValue(state, i, key))}"${can ? '' : ' disabled'}></div>`).join('')}</div>
        </li>`).join('')}</ul>
        ${can ? `<div class="send-bar" data-box-bar>${saveBar(ctx)}</div>` : ''}
      </section>` : ''}
      ${fix.length ? `<section class="panel" aria-labelledby="sheet-fix">
        <div class="sheet-head"><h2 id="sheet-fix">Falta corrigir <span class="board-count">${num(fix.length)}</span></h2></div>
        <p class="hint">A Shopee não aceita assim. Toque no produto para abrir.</p>
        <ul class="choice-list">${fix.map(i => `<li><a class="choice" href="#/fila/${esc(i.id)}">${icon('alert')}<span><strong>${esc(i.name)}</strong><small>${esc(i.reasons.join('; '))}</small></span></a></li>`).join('')}</ul>
      </section>` : ''}
      ${pickSection(ctx, {
        group: 'sent', title: 'Já baixados: subiu na Shopee?',
        hint: 'Depois de subir a planilha e a Shopee aceitar, confirme aqui. Se algum foi recusado, desmarque antes.',
        actions: can ? button(`Já subi (${num(sent)})`, { action: 'sheet-done', icon: 'check', variant: 'primary', disabled: !sent })
          + button('Baixar de novo', { action: 'sheet-download', icon: 'download', variant: 'ghost', data: { group: 'sent' }, disabled: !sent }) : ''
      })}
      ${preparing.length ? `<details class="panel int-help sheet-preparing"><summary>Ainda sem aprovação: ${products(preparing.length)}</summary>
        <p class="hint">Entram na lista de cima assim que as fotos e o texto forem aprovados em <a href="#/fila">Anúncios</a>.</p>
        <ul class="choice-list">${preparing.map(i => `<li><a class="choice" href="#/fila/${esc(i.id)}">${icon('queue')}<span><strong>${esc(i.name)}</strong><small>${esc(QUEUE_STAGES[i.stage].label)}</small></span></a></li>`).join('')}</ul>
      </details>` : ''}
      <details class="panel int-help"><summary>Como subir a planilha na Shopee</summary>
        <ol class="sheet-steps">
          <li>Toque em <strong>Baixar planilha</strong>. O arquivo vai para a pasta Downloads.</li>
          <li>No painel do vendedor da Shopee, abra <strong>Meus Produtos</strong> e a opção de adicionar em massa (a mesma de onde se baixa o modelo).</li>
          <li>Envie o arquivo e espere a Shopee conferir. A categoria é ela que escolhe: confira se ficou certa e preencha a marca, se ela pedir.</li>
          <li>Volte aqui e toque em <strong>Já subi</strong>.</li>
        </ol>
        <p class="hint">O preço e o estoque da Shopee não mudam sozinhos. Quando o preço mudar aqui, o anúncio avisa “atualize o anúncio”.</p>
      </details>`;
  },

  changes: {
    'sheet-pick'(ctx, el) {
      if (el.checked) ctx.state.off.delete(el.value); else ctx.state.off.add(el.value);
      ctx.rerender();
    }
  },

  inputs: {
    sheetBox(ctx, el) {
      const id = el.closest('[data-box]').dataset.box;
      (ctx.state.box[id] ??= {})[el.dataset.k] = el.value;
      const bar = document.querySelector('[data-box-bar]');
      if (bar) bar.innerHTML = saveBar(ctx);
    }
  },

  actions: {
    'sheet-all'(ctx, el) {
      const list = ofGroup(ctx, el.dataset.group);
      const all = list.every(i => !ctx.state.off.has(i.id));
      list.forEach(i => (all ? ctx.state.off.add(i.id) : ctx.state.off.delete(i.id)));
      ctx.rerender();
    },
    async 'sheet-download'(ctx, el) {
      const ids = pickedOf(ctx, el.dataset.group);
      el.disabled = true;
      try {
        const file = await post('/shopee/sheet', { ids });
        const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
        const link = Object.assign(document.createElement('a'), { href: url, download: file.filename });
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        toast(`Planilha com ${products(file.count)} baixada. Agora suba no painel da Shopee.${file.left ? ` ${products(file.left)} ficaram de fora: confira a lista.` : ''}`, file.left ? 'warn' : undefined);
      } finally { el.disabled = false; }
      await ctx.refresh();
      ctx.refreshBadges();
    },
    'sheet-fix-box'(ctx, el) {
      ctx.state.fixBox.add(el.dataset.id);
      ctx.rerender();
      document.querySelector(`[data-box="${CSS.escape(el.dataset.id)}"]`)?.scrollIntoView({ block: 'center' });
      document.getElementById(`b-${el.dataset.id}-weightKg`)?.focus({ preventScroll: true });
    },
    async 'sheet-boxes'(ctx, el) {
      // Os que faltam preencher continuam na tela.
      const rows = toMeasure(ctx).filter(i => el.dataset.only !== 'changed' || boxChanged(ctx.state, i)).map(i => ({ id: i.id, box: Object.fromEntries(BOX.map(([key]) => [key, boxValue(ctx.state, i, key)])) }));
      const full = rows.filter(r => Object.values(r.box).every(v => Number(v) > 0));
      if (!full.length) return toast('Preencha os quatro campos de pelo menos um produto.', 'warn');
      const left = rows.length - full.length;
      document.querySelectorAll('[data-box-bar] button').forEach(b => { b.disabled = true; });
      try {
        const { results } = await post('/shopee/sheet/boxes', { items: full });
        const bad = results.filter(r => !r.ok);
        const saved = results.length - bad.length;
        results.filter(r => r.ok).forEach(r => { delete ctx.state.box[r.id]; ctx.state.fixBox.delete(r.id); });
        toast(`Peso e medidas de ${products(saved)} salvos.${left ? ` Em ${products(left)} ainda falta preencher.` : ''}${bad.length ? ` Não salvou ${bad[0].name}: ${bad[0].error}` : ''}`, bad.length || left ? 'warn' : undefined);
      } finally { document.querySelectorAll('[data-box-bar] button').forEach(b => { b.disabled = false; }); }
      await ctx.refresh();
    },
    async 'sheet-done'(ctx, el) {
      const ids = pickedOf(ctx, 'sent');
      const ok = await confirmDialog({
        title: `${products(ids.length)} à venda na Shopee?`,
        text: 'Confirme só depois que a Shopee aceitar a planilha. Eles saem desta lista e ficam como “à venda” na Shopee.',
        confirmLabel: 'Sim, já subi'
      });
      if (ok === null) return;
      el.disabled = true;
      try {
        const { results } = await post('/shopee/sheet/done', { ids });
        const bad = results.filter(r => !r.ok);
        toast(bad.length ? `${products(bad.length)} não deu para confirmar: ${bad[0].error}` : `Pronto: ${products(results.length)} à venda na Shopee.`, bad.length ? 'warn' : undefined);
      } finally { el.disabled = false; }
      ctx.invalidate();
      await ctx.refresh();
      ctx.refreshBadges();
    }
  }
};

export default view;
