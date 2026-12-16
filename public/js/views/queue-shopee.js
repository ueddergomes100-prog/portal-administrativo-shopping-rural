// Shopee dentro de Anúncios (com a loja ligada em Conexões): conferir e colocar à venda, mudar os dados
// do anúncio de lá e mandar vários de uma vez. As listas (categoria, marca…) vêm da própria Shopee.
import { get, post } from '../api.js';
import { esc, icon, money, num, notice, button, field, openModal, closeTopLayer, toast, confirmDialog, formData } from '../ui.js';

const TAX_FIELDS = [
  ['ncm', 'NCM', '8 números'], ['cest', 'CEST', '7 números (se tiver)'],
  ['same_state_cfop', 'CFOP dentro do estado', 'ex.: 5102'], ['diff_state_cfop', 'CFOP para outro estado', 'ex.: 6102'],
  ['csosn', 'CSOSN', 'ex.: 102'], ['origin', 'Origem', '0 = nacional'], ['measure_unit', 'Unidade na nota', 'ex.: UN']
];

const BOX_FIELDS = [['weightKg', 'Peso (kg)', '0.001'], ['heightCm', 'Altura (cm)', '0.1'], ['widthCm', 'Largura (cm)', '0.1'], ['lengthCm', 'Comprimento (cm)', '0.1']];

// ---------------------------------------------------------------------------
// Cartão "Shopee" em "Onde está à venda"
// ---------------------------------------------------------------------------
export function shopeeListingCard(item, listing) {
  const done = listing.status === 'done';
  const data = { channel: 'shopee' };
  if (!done) {
    return {
      text: 'Toque em “Colocar à venda na Shopee”: o portal cria o anúncio lá e cuida do preço e do estoque.',
      actions: button('Colocar à venda na Shopee', { action: 'shopee-open', icon: 'send', variant: 'primary small' })
        + button('Já anunciei', { action: 'record-listing', variant: 'ghost small', data })
    };
  }
  if (!listing.auto) {
    return {
      text: 'Anúncio feito à mão: o preço e o estoque de lá não mudam sozinhos.',
      actions: button('Deixar no automático', { action: 'record-listing', icon: 'sync', variant: 'small', data })
        + (listing.needsUpdate ? button('Já atualizei o anúncio', { action: 'record-listing', icon: 'check', variant: 'primary small', data }) : '')
        + button('Desmarcar', { action: 'remove-listing', icon: 'close', variant: 'ghost small', data })
    };
  }
  return {
    text: 'O portal cuida do preço e do estoque deste anúncio.',
    warning: listing.needsUpdate ? 'A promoção mudou: cadastre lá na Shopee' : '',
    problem: [listing.syncError, listing.contentError].filter(Boolean).map(text => notice(esc(text), 'danger')).join(''),
    actions: (listing.syncError ? button('Tentar de novo', { action: 'shopee-retry', icon: 'sync', variant: 'primary small' }) : '')
      + (listing.needsUpdate ? button('Já cadastrei a promoção', { action: 'record-listing', icon: 'check', variant: 'primary small', data }) : '')
      + button('Mudar dados na Shopee', { action: 'shopee-open', icon: 'edit', variant: 'small' })
      + button('Tirar da Shopee', { action: 'remove-listing', icon: 'pause', variant: 'ghost small danger-text', data })
  };
}

// ---------------------------------------------------------------------------
// Tela "Colocar à venda na Shopee"
// ---------------------------------------------------------------------------
const optionName = (attribute, value) => attribute.options.find(o => String(o.id) === String(value))?.name ?? value ?? '';

function attributeField(a) {
  const name = `attr_${a.id}`;
  if (a.type === 'choices' && a.options.length) {
    return field(name, a.name, { type: 'checkboxes', required: true, full: true, value: a.values.map(String), options: a.options.map(o => [String(o.id), o.name]) });
  }
  if (a.type === 'choice' && a.options.length && !a.custom) {
    return field(name, a.name, { type: 'select', required: true, value: a.values[0] ?? '', options: [['', 'Escolha…'], ...a.options.map(o => [String(o.id), o.name])] });
  }
  const unit = a.units.length ? field(`unit_${a.id}`, `Medida de ${a.name}`, { type: 'select', value: a.unit || a.units[0], options: a.units }) : '';
  return (a.options.length ? suggestField(name, a.name, optionName(a, a.values[0]), a.options.map(o => o.name), { required: true }) : field(name, a.name, { required: true, max: 200, value: a.values[0] ?? '' })) + unit;
}

// Campo de texto com as sugestões da Shopee embaixo enquanto a pessoa escreve.
function suggestField(name, label, value, options, { required = false, hint = '' } = {}) {
  const id = `sh-${name}`;
  return `<div class="field"><label for="${id}">${esc(label)}${required ? ' <span class="req" aria-hidden="true">*</span>' : ''}</label>
    <input id="${id}" name="${esc(name)}" value="${esc(value)}" list="${id}-list" maxlength="200" autocomplete="off"${required ? ' required' : ''}>
    <datalist id="${id}-list">${options.map(o => `<option value="${esc(o)}"></option>`).join('')}</datalist>
    ${hint ? `<small class="hint">${esc(hint)}</small>` : ''}</div>`;
}

const categoryChoice = (c, current) => `<li><button type="button" class="choice" data-action="shopee-category" data-id="${esc(c.id)}"${c.id === current ? ' aria-current="true"' : ''}>${icon(c.id === current ? 'check' : 'tag')}<span><strong>${esc(c.path.split(' › ').at(-1))}</strong><small>${esc(c.path)}</small></span></button></li>`;

function formBody(form, selling) {
  if (form.missing.length) {
    return notice(`<strong>Falta preencher em “Texto e fotos do anúncio”:</strong> ${esc(form.missing.join(', '))}. A Shopee não aceita sem isso. Quem aprova precisa voltar este anúncio para “Preparando”, no rodapé da ficha.`, 'warn');
  }
  const others = form.suggested.filter(c => c.id !== form.category?.id);
  const hasTax = Object.keys(form.tax).length > 0;
  return `<form data-form="shopeePublish" id="shopeeForm" class="form-grid" data-category="${esc(form.category?.id || '')}">
    <div class="full callout-plain">
      <p class="mono"><strong>${money(form.price)}</strong> · ${num(form.stock)} em estoque</p>
      <p class="hint">As fotos e a descrição vão deste anúncio. Daqui para a frente, o portal muda o preço e o estoque na Shopee sozinho.</p>
    </div>
    ${field('name', 'Nome na Shopee', { required: true, full: true, max: form.nameMax, value: form.name })}
    <div class="full"><strong>Categoria na Shopee</strong>
      ${form.category ? `<p>${esc(form.category.path)}</p>` : notice('A Shopee não sugeriu uma categoria. Procure abaixo.', 'warn')}
      <details class="int-help"${form.category ? '' : ' open'}><summary>${form.category ? 'Trocar a categoria' : 'Procurar a categoria'}</summary>
        <label class="search">${icon('search')}<span class="sr-only">Procurar categoria</span><input type="search" data-input="shopeeCategory" placeholder="Ex.: ração para cachorro" autocomplete="off"></label>
        <ul class="choice-list" id="shopeeCategories" aria-live="polite">${others.map(c => categoryChoice(c)).join('')}</ul>
      </details>
    </div>
    <div class="full"><strong>Peso e medidas da embalagem</strong>
      <p class="hint">${form.box.estimated ? '<strong>Estimados pela IA: confira com a balança e a fita.</strong> ' : ''}A Shopee calcula o frete por aqui. Valem também para o frete do site.</p>
      <div class="box-grid">${BOX_FIELDS.map(([key, label, step]) => field(`box_${key}`, label, { type: 'number', required: true, min: 0, step, value: form.box[key] ?? '' })).join('')}</div>
    </div>
    ${form.category ? `${suggestField('brand', 'Marca', form.brand, form.brandNames, { hint: 'Escreva e escolha da lista. Em branco, vai como “sem marca”.' })}
    ${form.attributes.map(attributeField).join('')}
    <details class="full int-help"${hasTax ? ' open' : ''}><summary>Dados para a nota fiscal</summary>
      <p class="hint">Só se a loja emite a nota pela Shopee. Peça ao contador; o CFOP, o CSOSN e a origem ficam guardados para os próximos.</p>
      <div class="form-grid">${TAX_FIELDS.map(([key, label, hint]) => field(`tax_${key}`, label, { value: form.tax[key] || '', max: 12, hint })).join('')}</div>
    </details>` : ''}
    <div class="form-error full"></div>
  </form>`;
}

// `typed`: o que a pessoa já tinha escrito quando trocou a categoria (nome, peso e medidas).
async function openForm(ctx, { categoryId, typed } = {}) {
  const item = ctx.state.current;
  const selling = item.listings?.shopee?.status === 'done';
  const title = selling ? 'Mudar dados na Shopee' : 'Colocar à venda na Shopee';
  openModal({ title, size: 'wide', body: '<p role="status">Buscando as categorias e as marcas na Shopee…</p>' });
  const status = document.querySelector('#modal [role=status]');
  let form;
  try {
    form = await get(`/queue/${encodeURIComponent(item.id)}/shopee`, categoryId ? { category: categoryId } : {});
  } catch (error) {
    if (status?.isConnected) closeTopLayer();
    throw error;
  }
  if (!status?.isConnected) return; // fechou enquanto buscava
  if (typed) { form.name = typed.name || form.name; Object.assign(form.box, typed.box); }
  const ready = !form.missing.length && form.category;
  openModal({
    title, size: 'wide', body: formBody(form, selling),
    footer: `<button type="button" class="btn ghost" data-action="close-layer">${ready ? 'Cancelar' : 'Fechar'}</button>${ready ? `<button type="submit" class="btn primary" form="shopeeForm">${selling ? 'Mandar para a Shopee' : 'Colocar à venda na Shopee'}</button>` : ''}`
  });
}

function readForm(data, categoryId) {
  const pick = prefix => Object.entries(data).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value]);
  const units = Object.fromEntries(pick('unit_'));
  return {
    name: data.name, categoryId: Number(categoryId), brand: data.brand, tax: Object.fromEntries(pick('tax_')), box: Object.fromEntries(pick('box_')),
    attributes: Object.fromEntries(pick('attr_').map(([id, value]) => [id, { values: [].concat(value).filter(Boolean), unit: units[id] }]))
  };
}

// ---------------------------------------------------------------------------
// Vários de uma vez
// ---------------------------------------------------------------------------
export const canBulkShopee = item => !!item.can?.shopee && item.listings?.shopee?.status !== 'done';

async function publishMany(items) {
  openModal({
    title: 'Colocando à venda na Shopee',
    body: `<p role="status" id="shopeeProgress"></p><p class="hint">Cada um leva alguns segundos, por causa das fotos. Deixe esta página aberta até terminar.</p>`
  });
  const failed = [];
  for (const [i, item] of items.entries()) {
    const out = document.getElementById('shopeeProgress');
    if (out) out.innerHTML = `<strong>${num(i + 1)} de ${num(items.length)}:</strong> ${esc(item.productSnapshot.name)}`;
    try { await post(`/queue/${encodeURIComponent(item.id)}/shopee`, { auto: true }); } catch (error) { failed.push({ item, reason: error.message }); }
  }
  return failed;
}

let searchTimer;
let searchSeq = 0;

// `h`: o que vem da tela Anúncios (recarregar a ficha e sair do modo "Marcar vários").
export const shopeeActions = h => ({
  'shopee-open': ctx => openForm(ctx),
  // Da lista dos que ficaram de fora para a ficha: fecha a lista antes, senão ela fica por trás da ficha.
  'shopee-fix'(ctx, el) { closeTopLayer(); ctx.navigate(`fila/${el.dataset.id}`); },
  'shopee-category'(ctx, el) {
    const form = document.getElementById('shopeeForm');
    return openForm(ctx, { categoryId: el.dataset.id, typed: form && readForm(formData(form)) });
  },
  async 'shopee-retry'(ctx, el) {
    el.disabled = true;
    try {
      const r = await post('/shopee/sync');
      toast(r.failed ? 'A Shopee ainda não aceitou. Veja o motivo no anúncio.' : 'Pronto: o anúncio está em dia na Shopee.', r.failed ? 'warn' : undefined);
    } finally { el.disabled = false; }
    await h.afterChange(ctx, ctx.state.current.id);
  },
  async 'bulk-shopee'(ctx) {
    const items = ctx.data.items.filter(i => ctx.state.picked.has(i.id) && canBulkShopee(i));
    if (!items.length) return toast('Nenhum dos marcados está aprovado e esperando para entrar na Shopee.', 'warn');
    const ok = await confirmDialog({
      title: items.length === 1 ? 'Colocar 1 anúncio na Shopee?' : `Colocar ${num(items.length)} anúncios na Shopee?`,
      text: 'O portal usa a categoria que a própria Shopee sugere. Onde ela pedir mais algum dado, o anúncio fica de fora e você vê o motivo no final.',
      confirmLabel: 'Colocar à venda na Shopee'
    });
    if (ok === null) return;
    const failed = await publishMany(items);
    const sent = items.length - failed.length;
    h.stopPicking(ctx);
    ctx.invalidate();
    await ctx.refresh();
    ctx.refreshBadges();
    const summary = sent === 1 ? '1 anúncio entrou na Shopee.' : `${num(sent)} anúncios entraram na Shopee.`;
    if (!failed.length) { closeTopLayer(); return toast(summary); }
    openModal({
      title: 'Alguns ficaram de fora',
      body: `<p>${sent ? summary : 'Nenhum anúncio entrou na Shopee.'} Toque em cada um para resolver:</p>
        <ul class="choice-list">${failed.map(f => `<li><button type="button" class="choice" data-action="shopee-fix" data-id="${esc(f.item.id)}">${icon('alert')}<span><strong>${esc(f.item.productSnapshot.name)}</strong><small>${esc(f.reason)}</small></span></button></li>`).join('')}</ul>`,
      footer: '<button type="button" class="btn" data-action="close-layer">Fechar</button>'
    });
  }
});

export const shopeeInputs = {
  shopeeCategory(ctx, el) {
    clearTimeout(searchTimer);
    const seq = ++searchSeq;
    searchTimer = setTimeout(async () => {
      const list = document.getElementById('shopeeCategories');
      const search = el.value.trim();
      if (!list || search.length < 3) return;
      const { categories } = await get('/shopee/categories', { search }).catch(() => ({ categories: null }));
      if (seq !== searchSeq || !list.isConnected) return; // já escreveu outra coisa
      list.innerHTML = categories?.length ? categories.map(c => categoryChoice(c)).join('')
        : `<li class="hint">${categories ? 'Nenhuma categoria com esse nome. Tente uma palavra só.' : 'A Shopee não respondeu. Tente de novo.'}</li>`;
    }, 350);
  }
};

export const shopeeForms = h => ({
  async shopeePublish(ctx, data, form) {
    const item = ctx.state.current;
    const selling = item.listings?.shopee?.status === 'done';
    await post(`/queue/${encodeURIComponent(item.id)}/shopee`, readForm(data, form.dataset.category));
    closeTopLayer();
    toast(selling ? 'Anúncio atualizado na Shopee.' : 'Produto à venda na Shopee.');
    await h.afterChange(ctx, item.id);
  }
});
