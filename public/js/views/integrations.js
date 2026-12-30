// Integrações: estado real de cada conexão, o que falta configurar e ações de sincronização.
import { get, post, patch, del } from '../api.js';
import { esc, icon, num, relative, dateTime, pageHead, notice, button, field, openModal, closeTopLayer, toast, confirmDialog, statusTag } from '../ui.js';
import { INTEGRATION_STATUS, MARKETS } from '../../shared/domain.js';

const HELP = {
  uniplus: 'O servidor da loja lê a API local do UniPlus e atualiza o catálogo no intervalo de UNIPLUS_SYNC_SECONDS. Com o portal na Vercel, rode `npm run connector` na máquina do UniPlus.',
  site: 'O site próprio lê o catálogo publicado em /api/store/catalog e envia os pedidos (com a situação do pagamento) para /api/store/orders usando STORE_API_TOKEN. Contrato completo em docs/SITE.md.',
  shopee: '1) Em open.shopee.com, crie a conta de desenvolvedor com o CNPJ da loja e espere a aprovação (até 3 dias úteis). 2) Em Console › App List, crie um App do tipo “Seller In-House System” e, em Redirect URL Domain, coloque o endereço do portal. 3) Coloque o Partner ID e a Partner Key do App em SHOPEE_PARTNER_ID e SHOPEE_PARTNER_KEY na Vercel e publique de novo. 4) Volte aqui, toque em “Ligar a loja” e autorize com a conta da loja na Shopee. A autorização vale até 1 ano; quando vencer, é só ligar de novo. Para testar antes com a loja de teste da Shopee: SHOPEE_SANDBOX=true.',
  mercadolivre: '1) Em developers.mercadolivre.com.br, entre com a conta da loja, crie uma aplicação com “Authorization Code”, “Refresh Token” e PKCE ligados, e coloque como endereço de retorno o endereço do portal seguido de /conexao-mercado-livre. Permissões: leitura e escrita em usuários e em publicação, só leitura em vendas. 2) Espere a aprovação (até 3 dias úteis). 3) Coloque o Client ID e a Client Secret em MERCADOLIVRE_CLIENT_ID e MERCADOLIVRE_CLIENT_SECRET na Vercel e publique de novo. 4) Volte aqui, toque em “Ligar a loja” e autorize com a conta principal da loja (a de colaborador não serve). A ligação se renova sozinha.',
  ga4: '1) No Google Cloud do projeto do portal, ative a “Google Analytics Data API”. 2) No Google Analytics, em Administrador › Gerenciamento de acesso à propriedade, dê acesso de Leitor ao e-mail mostrado acima. 3) Coloque o número da propriedade (Administrador › Detalhes da propriedade) em GA4_PROPERTY_ID na Vercel e publique de novo. O site precisa ter a tag do Analytics instalada.',
  googleads: 'Requer developer token aprovado, ID do cliente, app OAuth (client id/secret) e refresh token da conta de anúncios.',
  metaads: 'No Gerenciador de Negócios da Meta, crie um usuário do sistema, dê a ele acesso à conta de anúncios e gere um token com a permissão ads_read. Coloque na Vercel META_AD_ACCOUNT_ID (o número da conta de anúncios) e META_ACCESS_TOKEN, e publique de novo. Para trazer os contatos dos formulários do Facebook/Instagram, um token da página com leads_retrieval.',
  agent: '1) Crie uma conta em console.anthropic.com (a empresa do Claude), coloque crédito em Billing e, se quiser, um limite de gasto por mês em Limits. 2) Em API Keys, crie uma chave. 3) Coloque a chave em ANTHROPIC_API_KEY na Vercel e publique de novo. Daí em diante, cada produto que o dono manda preparar é pesquisado pelo agente (fotos e texto) e chega para a pessoa de Vendas na internet conferir. O modelo usado é o claude-sonnet-5-6; para trocar, AGENT_MODEL.',
  leads: 'Defina LEADS_WEBHOOK_TOKEN no servidor. Ferramentas externas enviam leads para /api/leads/inbound com esse token (detalhes em Resultados).'
};

export default {
  id: 'integracoes',
  title: 'Conexões',
  icon: 'link',

  load: () => get('/integrations'),

  render({ user, config, data }) {
    const manage = ['owner', 'manager'].includes(user.role);
    const seller = manage || user.role === 'site';
    return `${pageHead({ title: 'Conexões', lead: 'Veja se o portal está ligado ao sistema da loja, ao site e às contas de anúncios. Se algo estiver com problema, avise quem instalou o portal.' })}
    <div class="int-list">${data.integrations.map(i => `
      <section class="panel int-card" aria-labelledby="int-${i.id}">
        <div class="int-head">
          <div><h2 id="int-${i.id}">${esc(i.name)}</h2><p class="muted">${esc(i.role)}</p></div>
          ${statusTag(INTEGRATION_STATUS, i.status)}
        </div>
        <dl class="facts">
          <div><dt>Última atualização</dt><dd>${i.lastSyncAt ? `${esc(relative(i.lastSyncAt))} <small>${dateTime(i.lastSyncAt)}</small>` : 'Ainda não'}</dd></div>
          ${i.itemCount !== null ? `<div><dt>Itens recebidos da última vez</dt><dd class="mono">${num(i.itemCount)}</dd></div>` : ''}
          ${i.usage ? `<div><dt>Anúncios preparados este mês</dt><dd class="mono">${num(i.usage.items)}${i.usage.failed ? ` <small>(${i.usage.failed === 1 ? '1 não deu certo' : `${num(i.usage.failed)} não deram certo`})</small>` : ''}</dd></div>
            <div><dt>Gasto do agente este mês</dt><dd class="mono">US$ ${esc(i.usage.usd.toFixed(2))} <small>(cerca de R$ ${esc((i.usage.usd * 5.6).toFixed(2).replace('.', ','))})</small></dd></div>` : ''}
          ${i.shopName ? `<div><dt>Loja ligada</dt><dd>${esc(i.shopName)}${i.sandbox ? ' <small>(loja de teste)</small>' : ''}</dd></div>` : ''}
          ${i.settings?.storeUrl ? `<div><dt>Endereço</dt><dd><a href="${esc(i.settings.storeUrl)}" target="_blank" rel="noopener noreferrer">${esc(i.settings.storeUrl)} ${icon('external')}</a></dd></div>` : ''}
        </dl>
        ${i.lastError ? notice(`<strong>Problema${i.lastErrorAt ? ' ' + esc(relative(i.lastErrorAt)) : ''}:</strong> ${esc(i.lastError)}`, 'danger') : ''}
        ${MARKETS[i.id] && !i.missingEnv.length && !i.linked ? notice(`Falta o dono da loja autorizar. Toque em <strong>Ligar a loja</strong>: abre a página ${MARKETS[i.id].of}, entre com a conta da loja e confirme.`, 'info') : ''}
        ${i.accessEmail && i.status !== 'connected' ? notice(`No Google Analytics, dê acesso de <strong>Leitor</strong> para este e-mail:<br><code class="int-email">${esc(i.accessEmail)}</code>`, 'info') : ''}
        ${i.missingEnv.length ? '<p class="hint">Falta terminar a ligação. Quem instala o portal vê o que falta em “Como ligar”.</p>' : ''}
        ${!i.implemented ? '<p class="hint">Esta conexão ainda não está pronta no portal. Vem numa próxima etapa.</p>' : ''}
        <details class="int-help"><summary>Como ligar (para quem instala o portal)</summary><p>${esc(HELP[i.id])}</p>${i.missingEnv.length ? `<p class="hint">Falta no servidor: ${i.missingEnv.map(v => `<code>${esc(v)}</code>`).join(' ')}</p>` : ''}</details>
        <div class="int-actions">
          ${i.id === 'uniplus' && manage && !i.missingEnv.length && config.mediaAvailable ? button('Atualizar agora', { action: 'sync-uniplus', icon: 'sync' }) : ''}
          ${MARKETS[i.id] && seller && !i.missingEnv.length ? (i.linked
            ? button('Atualizar agora', { action: 'market-sync', icon: 'sync', data: { id: i.id } }) + (manage ? button('Desligar', { action: 'market-unlink', icon: 'close', variant: 'ghost danger-text', data: { id: i.id } }) : '')
            : button('Ligar a loja', { action: 'market-link', icon: 'link', variant: 'primary', data: { id: i.id } })) : ''}
          ${manage ? button('Anotações', { action: 'settings', icon: 'settings', variant: 'ghost', data: { id: i.id } }) : ''}
        </div>
      </section>`).join('')}
    </div>`;
  },

  actions: {
    // Abre a página de lá; ela devolve a pessoa em /conexao-… (app.js termina a ligação).
    async 'market-link'(ctx, el) {
      el.disabled = true;
      try { location.href = (await post(`/${el.dataset.id}/link`)).url; } catch (error) { el.disabled = false; throw error; }
    },
    async 'market-sync'(ctx, el) {
      const { id } = el.dataset;
      const { at, name } = MARKETS[id];
      el.disabled = true;
      toast(`Conferindo os pedidos, o preço e o estoque ${at}…`, 'info');
      try {
        const r = await post(`/${id}/sync`);
        toast(r.failed ? `${r.failed === 1 ? '1 anúncio não foi aceito' : `${num(r.failed)} anúncios não foram aceitos`} ${at}. Veja em Anúncios.` : `${name}: tudo em dia.`, r.failed ? 'warn' : undefined);
      } finally { el.disabled = false; }
      await ctx.refresh();
    },
    async 'market-unlink'(ctx, el) {
      const { id } = el.dataset;
      const { the, at, name } = MARKETS[id];
      const ok = await confirmDialog({
        title: `Desligar ${the}?`,
        text: `Os anúncios continuam à venda ${at}, mas o preço e o estoque param de mudar sozinhos e os pedidos novos não chegam mais aqui.`,
        confirmLabel: 'Desligar', tone: 'danger'
      });
      if (ok === null) return;
      await del(`/${id}/link`);
      toast(`${name}: ligação desfeita.`);
      await ctx.refresh();
    },
    async 'sync-uniplus'(ctx) {
      toast('Buscando os produtos no sistema da loja…', 'info');
      const r = await post('/products/sync');
      toast(r.skipped ? 'Já tem uma atualização em andamento. Espere um pouco.' : `${num(r.received)} produtos atualizados.`);
      await ctx.refresh();
    },
    settings(ctx, el) {
      const i = ctx.data.integrations.find(x => x.id === el.dataset.id);
      openModal({
        title: `Anotações · ${i.name}`,
        body: `<form data-form="settings" id="intForm" class="form-grid" data-id="${esc(i.id)}">
          ${field('notes', 'Anotações da equipe', { type: 'textarea', full: true, rows: 3, value: i.settings.notes, max: 500 })}
          <p class="full hint">Não escreva senhas nem códigos de acesso aqui.</p>
          <div class="form-error full"></div>
        </form>`,
        footer: `<button type="button" class="btn ghost" data-action="close-layer">Cancelar</button><button type="submit" class="btn primary" form="intForm">Salvar</button>`
      });
    }
  },

  forms: {
    async settings(ctx, data, form) {
      await patch(`/integrations/${form.dataset.id}`, data);
      closeTopLayer();
      toast('Anotações salvas.');
      await ctx.refresh();
    }
  }
};
