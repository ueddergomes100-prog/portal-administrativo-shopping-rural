// Regras de negócio compartilhadas entre o servidor (Node) e o navegador.
// Este arquivo é a fonte única de papéis, etapas e transições. Ao mudar um fluxo,
// mude aqui primeiro: o servidor valida com estas tabelas e a interface desenha com elas.

export const ROLES = {
  owner: { label: 'Dono', description: 'Vê tudo, escolhe o que vender e aprova o que a equipe prepara.' },
  manager: { label: 'Gerente', description: 'Cria promoções e campanhas e pede as artes para o marketing.' },
  marketing: { label: 'Marketing', description: 'Faz as artes e cuida da divulgação da loja.' },
  site: { label: 'Vendas na internet', description: 'Prepara fotos e textos e coloca os produtos à venda no site, na Shopee e no Mercado Livre. Também consulta a tela do caixa do clube.' },
  cashier: { label: 'Caixa', description: 'Vê só a janela do clube: quem é sócio, quanto tem para usar e “Desconto dado”.' }
};
export const ROLE_KEYS = Object.keys(ROLES);

// Gerente só aprova quando o dono marcar "pode aprovar" no cadastro dele.
export function canApprove(user) {
  return !!user && (user.role === 'owner' || (user.role === 'manager' && user.canApprove === true));
}

// ---------------------------------------------------------------------------
// Fila de publicação de produtos
// disponível no UniPlus -> selecionado -> em preparação -> pronto p/ aprovação -> aprovado -> publicado
// ---------------------------------------------------------------------------
export const QUEUE_STAGES = {
  selected: { label: 'Escolhido', hint: 'O dono escolheu o produto para vender na internet.', tone: 'neutral' },
  preparing: { label: 'Preparando', hint: 'Fotos e texto do anúncio estão sendo feitos.', tone: 'info' },
  review: { label: 'Esperando aprovação', hint: 'Fotos e texto prontos. Falta o dono ou o gerente aprovar.', tone: 'warn' },
  approved: { label: 'Aprovado', hint: 'Pode ser colocado à venda no site, na Shopee e no Mercado Livre.', tone: 'ok' },
  published: { label: 'À venda', hint: 'Já está à venda na internet.', tone: 'done' },
  blocked: { label: 'Pausado', hint: 'Parado por decisão do dono ou do gerente.', tone: 'danger' },
  archived: { label: 'Guardado', hint: 'Saiu do dia a dia, mas continua registrado.', tone: 'muted' }
};
export const QUEUE_FLOW = ['selected', 'preparing', 'review', 'approved', 'published'];
// Já está à venda naquele lugar (ou em algum, sem `channelId`)? Sai dos pendentes e vai para Publicados.
// Anúncio que voltou para correção continua pendente, mesmo estando no ar.
export const isOnSale = (item, channelId = '') => ['approved', 'published'].includes(item.stage)
  && (item.channels || []).some(c => (!channelId || c.id === channelId) && item.listings?.[c.id]?.status === 'done');

// Quem prepara o anúncio (texto, fotos) e coloca à venda depende de como a loja divide o trabalho
// (Ajustes → Equipe, caixinha "Cada um faz a sua parte", documento `settings/workflow` = { split }):
// - desligada (padrão, loja pequena): o dono ou o gerente fazem tudo sozinhos — escolhem, preparam,
//   aprovam e colocam à venda — junto com a pessoa das vendas na internet, se houver;
// - ligada: o dono (ou o gerente que aprova) escolhe e manda preparar; SÓ a pessoa das vendas na
//   internet prepara e coloca à venda; o dono ou o gerente aprovam.
// A aprovação é sempre só de quem pode aprovar (canApprove).
export function preparersFor(workflow) {
  return workflow?.split ? ['site'] : ['site', 'owner', 'manager'];
}
export function isPreparer(user, workflow) {
  return !!user && preparersFor(workflow).includes(user.role);
}

// Quem pode mover de qual etapa para qual. `approver` = canApprove(user); `preparer` = isPreparer(user, workflow).
// A ida para `published` NÃO está aqui: acontece sozinha quando TODOS os canais escolhidos
// estão publicados (site próprio: publicado no catálogo; marketplaces: anúncio registrado por uma pessoa).
export const QUEUE_TRANSITIONS = [
  { from: 'selected', to: 'preparing', who: ['preparer'], label: 'Começar a preparar' },
  { from: 'preparing', to: 'review', who: ['preparer'], label: 'Mandar para aprovação', requires: 'content' },
  { from: 'review', to: 'approved', who: ['approver'], label: 'Aprovar' },
  { from: 'review', to: 'preparing', who: ['approver'], label: 'Pedir correção', requires: 'note' },
  { from: 'approved', to: 'preparing', who: ['approver'], label: 'Voltar para preparar', requires: 'note' },
  // Produto já à venda precisa de ajuste no texto/fotos: continua no site enquanto é revisado.
  { from: 'published', to: 'preparing', who: ['approver'], label: 'Corrigir anúncio', requires: 'note' },
  { from: ['selected', 'preparing', 'review', 'approved'], to: 'blocked', who: ['owner', 'manager'], label: 'Pausar', requires: 'note' },
  { from: 'blocked', to: 'selected', who: ['owner', 'manager'], label: 'Retomar' },
  { from: ['selected', 'preparing', 'review', 'approved', 'blocked', 'published'], to: 'archived', who: ['owner'], label: 'Guardar' },
  { from: 'archived', to: 'selected', who: ['owner'], label: 'Trazer de volta' }
];

export const PUBLISH_STATUS = {
  idle: 'Aguardando publicação',
  publishing: 'Enviando…',
  failed: 'Não deu certo — tente de novo',
  done: 'Publicado'
};
export const LISTING_STATUS = {
  idle: { label: 'Falta colocar à venda', tone: 'warn' },
  done: { label: 'À venda', tone: 'done' }
};

// ---------------------------------------------------------------------------
// Canais de venda e taxas
// Valores padrão: o dono ajusta em "Canais e taxas" (fica salvo em settings/channels).
// percent = comissão em %; fixed = tarifa fixa por venda em R$;
// fixedBelow = se preenchido, a tarifa fixa só vale para preços ABAIXO desse valor.
// integration: 'site' = site próprio (o portal publica no catálogo que o site lê);
//              null = marketplace: a equipe anuncia lá e registra o link aqui. Shopee e Mercado Livre, com a
//              conta ligada em Conexões, são feitos pelo portal (MARKETS e listings.<canal>.auto).
// ---------------------------------------------------------------------------
export const DEFAULT_CHANNELS = [
  { id: 'site', name: 'Site próprio', percent: 0, fixed: 0, fixedBelow: null, integration: 'site', active: true,
    note: 'Coloque a taxa do gateway de pagamento quando ele for escolhido (ex.: 4,99% no cartão).' },
  { id: 'shopee', name: 'Shopee', percent: 20, fixed: 6, fixedBelow: null, integration: null, active: true,
    note: 'Comissão + tarifa por item vendido. Confira a tabela vigente da Shopee.' },
  { id: 'mercadolivre', name: 'Mercado Livre', percent: 17, fixed: 0, fixedBelow: null, integration: null, active: true,
    note: 'Para anúncios baratos o ML cobra tarifa fixa: preencha a tarifa e o limite.' }
];

// Lugares que o portal sabe anunciar sozinho com a conta ligada, e como o nome entra nas frases.
export const MARKETS = {
  shopee: { name: 'Shopee', the: 'a Shopee', at: 'na Shopee', to: 'para a Shopee', of: 'da Shopee' },
  mercadolivre: { name: 'Mercado Livre', the: 'o Mercado Livre', at: 'no Mercado Livre', to: 'para o Mercado Livre', of: 'do Mercado Livre' }
};

const cents = value => Math.round((Number(value) || 0) * 100) / 100;

// Quanto o canal cobra e quanto sobra para a loja em uma venda a `price`.
export function channelFees(price, channel) {
  const value = cents(price);
  const percentFee = cents(value * (Number(channel.percent) || 0) / 100);
  const appliesFixed = channel.fixedBelow === null || channel.fixedBelow === undefined || channel.fixedBelow === '' || value < Number(channel.fixedBelow);
  const fixedFee = appliesFixed ? cents(channel.fixed) : 0;
  const fee = cents(percentFee + fixedFee);
  return { price: value, percentFee, fixedFee, fee, net: cents(value - fee) };
}

// Lucro depois da taxa do canal e do custo (quando o UniPlus informar custo).
// percent = lucro ÷ preço de venda (margem sobre a venda).
export function marginOf(fees, cost) {
  if (cost === null || cost === undefined || !(Number(cost) > 0)) return null;
  const value = cents(fees.net - cost);
  return { value, percent: fees.price > 0 ? Math.round((value / fees.price) * 1000) / 10 : 0 };
}

export const PRIORITIES = ['Baixa', 'Normal', 'Alta', 'Urgente'];

// ---------------------------------------------------------------------------
// Solicitações de arte
// ---------------------------------------------------------------------------
export const ART_STATUS = {
  requested: { label: 'Pedida', tone: 'neutral' },
  in_progress: { label: 'Sendo feita', tone: 'info' },
  awaiting_approval: { label: 'Esperando aprovação', tone: 'warn' },
  changes: { label: 'Precisa corrigir', tone: 'danger' },
  approved: { label: 'Aprovada', tone: 'ok' },
  published: { label: 'Publicada', tone: 'done' }
};
export const ART_FLOW = ['requested', 'in_progress', 'awaiting_approval', 'approved', 'published'];
export const ART_TRANSITIONS = [
  { from: 'requested', to: 'in_progress', who: ['marketing'], label: 'Começar a fazer' },
  { from: ['in_progress', 'changes'], to: 'awaiting_approval', who: ['marketing'], label: 'Mandar para aprovação', requires: 'file' },
  { from: 'changes', to: 'in_progress', who: ['marketing'], label: 'Voltar a fazer' },
  { from: 'awaiting_approval', to: 'approved', who: ['approver'], label: 'Aprovar arte' },
  { from: 'awaiting_approval', to: 'changes', who: ['approver'], label: 'Pedir correção', requires: 'note' },
  { from: 'approved', to: 'published', who: ['marketing', 'owner', 'manager'], label: 'Avisar onde foi publicada', requires: 'channels' }
];
export const ART_FORMATS = ['Post', 'Carrossel', 'Stories', 'Reels / vídeo', 'Banner do site', 'Impresso', 'Outro'];
export const ART_ORIGINS = { campaign: 'Campanha', promotion: 'Promoção', product: 'Produto' };
// Registro operacional: o portal NÃO envia nada sozinho para esses canais.
export const PUBLICATION_CHANNELS = ['WhatsApp', 'Instagram', 'Facebook', 'Site', 'Loja física', 'Outro'];

// ---------------------------------------------------------------------------
// Campanhas e promoções
// ---------------------------------------------------------------------------
export const CAMPAIGN_STATUS = {
  draft: { label: 'Rascunho', tone: 'neutral' },
  awaiting_approval: { label: 'Esperando aprovação', tone: 'warn' },
  approved: { label: 'Aprovada', tone: 'ok' },
  running: { label: 'Acontecendo', tone: 'info' },
  done: { label: 'Terminada', tone: 'done' },
  cancelled: { label: 'Cancelada', tone: 'muted' }
};
export const CAMPAIGN_TRANSITIONS = [
  { from: 'draft', to: 'awaiting_approval', who: ['owner', 'manager', 'marketing'], label: 'Mandar para aprovação' },
  { from: 'awaiting_approval', to: 'approved', who: ['approver'], label: 'Aprovar campanha' },
  { from: 'awaiting_approval', to: 'draft', who: ['approver'], label: 'Devolver para corrigir', requires: 'note' },
  { from: 'approved', to: 'running', who: ['owner', 'manager'], label: 'Começar campanha' },
  { from: 'running', to: 'done', who: ['owner', 'manager'], label: 'Terminar campanha' },
  { from: ['draft', 'awaiting_approval', 'approved', 'running'], to: 'cancelled', who: ['owner', 'manager'], label: 'Cancelar', requires: 'note' }
];
export const CAMPAIGN_CHANNELS = ['Site', 'Instagram', 'Facebook', 'WhatsApp', 'Google Ads', 'Meta Ads', 'Loja física'];
export const CAMPAIGN_OBJECTIVES = ['Vendas', 'Divulgação', 'Geração de leads', 'Engajamento', 'Evento na loja'];

export const PROMOTION_STATUS = {
  draft: { label: 'Rascunho', tone: 'neutral' },
  awaiting_approval: { label: 'Esperando aprovação', tone: 'warn' },
  approved: { label: 'Aprovada', tone: 'ok' },
  cancelled: { label: 'Cancelada', tone: 'muted' }
};
export const PROMOTION_TRANSITIONS = [
  { from: 'draft', to: 'awaiting_approval', who: ['owner', 'manager'], label: 'Mandar para aprovação' },
  { from: 'awaiting_approval', to: 'approved', who: ['approver'], label: 'Aprovar promoção' },
  { from: 'awaiting_approval', to: 'draft', who: ['approver'], label: 'Devolver para corrigir', requires: 'note' },
  { from: ['draft', 'awaiting_approval', 'approved'], to: 'cancelled', who: ['owner', 'manager'], label: 'Cancelar', requires: 'note' }
];

// Promoção aprovada ganha uma fase calculada pelas datas (fuso de São Paulo).
export function promotionPhase(promo, todayISO) {
  if (promo.status !== 'approved') return null;
  if (todayISO < promo.start) return { key: 'scheduled', label: 'Vai começar', tone: 'info' };
  if (todayISO > promo.end) return { key: 'ended', label: 'Já terminou', tone: 'muted' };
  return { key: 'active', label: 'Valendo hoje', tone: 'ok' };
}

// ---------------------------------------------------------------------------
// Leads e pedidos
// ---------------------------------------------------------------------------
export const LEAD_STATUS = {
  new: { label: 'Novo', tone: 'neutral' },
  contacted: { label: 'Conversando', tone: 'info' },
  qualified: { label: 'Quer comprar', tone: 'warn' },
  won: { label: 'Comprou', tone: 'ok' },
  lost: { label: 'Desistiu', tone: 'muted' },
  // Separado sozinho pelo filtro de robôs (server/services/lead-guard.js); fica fora da lista principal.
  spam: { label: 'Suspeito (robô)', tone: 'muted' }
};
export const LEAD_SOURCES = ['Site', 'WhatsApp', 'Instagram', 'Facebook', 'Meta Ads', 'Google Ads', 'Loja física', 'Indicação', 'Outro'];

// ---------------------------------------------------------------------------
// Pedidos do site próprio — mesmos códigos do site (src/types/commerce.ts no projeto do site).
// ---------------------------------------------------------------------------
export const ORDER_STATUS = {
  aguardando_pagamento: { label: 'Aguardando pagamento', tone: 'warn' },
  pago: { label: 'Pago', tone: 'ok' },
  separando: { label: 'Separando na loja', tone: 'info' },
  pronto_retirada: { label: 'Pronto para retirar', tone: 'info' },
  enviado: { label: 'Enviado', tone: 'info' },
  entregue: { label: 'Entregue', tone: 'done' },
  cancelado: { label: 'Cancelado', tone: 'muted' }
};
// A equipe da loja move o pedido no portal; o site lê o andamento (GET /api/store/orders/:id).
// Pagamento (aguardando -> pago / cancelado) vem do gateway, pelo site.
export const ORDER_TRANSITIONS = [
  { from: 'pago', to: 'separando', who: ['owner', 'manager', 'site'], label: 'Começar a separar' },
  { from: 'separando', to: 'pronto_retirada', who: ['owner', 'manager', 'site'], label: 'Pronto para retirar', delivery: 'retirada' },
  { from: 'separando', to: 'enviado', who: ['owner', 'manager', 'site'], label: 'Marcar como enviado', requires: 'tracking', delivery: 'entrega' },
  { from: ['pronto_retirada', 'enviado'], to: 'entregue', who: ['owner', 'manager', 'site'], label: 'Marcar como entregue' },
  { from: ['aguardando_pagamento', 'pago', 'separando', 'pronto_retirada'], to: 'cancelado', who: ['owner', 'manager'], label: 'Cancelar pedido', requires: 'note' }
];
export const PAYMENT_STATUS = { pendente: 'Pendente', aprovado: 'Aprovado', recusado: 'Recusado', expirado: 'Expirado' };
export const PAYMENT_METHODS = { pix: 'Pix', cartao: 'Cartão', boleto: 'Boleto' };
export const DELIVERY_METHODS = { retirada: 'Retirada na loja', motoboy: 'Entrega de motoboy', economica: 'Entrega econômica', expressa: 'Entrega expressa' };
// Entregas por transportadora cotadas no Melhor Envio: 'me-<id do serviço>' (ex.: me-1 = Correios PAC).
export const isDeliveryMethod = method => Object.hasOwn(DELIVERY_METHODS, method) || /^me-\d{1,4}$/.test(String(method));

// Serviços do Melhor Envio que a loja pode oferecer no site (ids da API do Melhor Envio).
export const CARRIER_SERVICES = {
  1: 'Correios PAC',
  2: 'Correios SEDEX',
  17: 'Correios Mini Envios',
  3: 'Jadlog .Package',
  4: 'Jadlog .Com'
};

// Estados do Brasil (para as cidades da entrega de motoboy).
export const BR_STATES = ['AC', 'AL', 'AM', 'AP', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MG', 'MS', 'MT', 'PA', 'PB', 'PE', 'PI', 'PR', 'RJ', 'RN', 'RO', 'RR', 'RS', 'SC', 'SE', 'SP', 'TO'];

// ---------------------------------------------------------------------------
// Cadastro do produto no site — mesmas chaves do site (src/data/products.ts).
// As categorias do site são editadas em Ajustes › Categorias do site (settings/categories) e vão
// para o site junto com o catálogo. Esta lista é só o ponto de partida (as que o site já tinha).
// ---------------------------------------------------------------------------
export const DEFAULT_SITE_CATEGORIES = [
  { id: 'racao-caes', name: 'Ração para cães', short: 'Ração cães', icon: 'dog' },
  { id: 'racao-gatos', name: 'Ração para gatos', short: 'Ração gatos', icon: 'cat' },
  { id: 'antiparasitario', name: 'Antipulgas e carrapatos', short: 'Antipulgas', icon: 'bug' },
  { id: 'medicamentos', name: 'Medicamentos', short: 'Medicamentos', icon: 'pill' },
  { id: 'petiscos', name: 'Petiscos', short: 'Petiscos', icon: 'bone' },
  { id: 'brinquedos', name: 'Brinquedos', short: 'Brinquedos', icon: 'toy' },
  { id: 'cama-banheiro', name: 'Cama e banheiro', short: 'Cama & banheiro', icon: 'bed' }
];
// Ícones que o site desenha. Os 7 primeiros já existiam; os outros o site precisa desenhar
// (enquanto não desenhar, mostra um ícone genérico).
export const CATEGORY_ICONS = {
  dog: 'Cachorro', cat: 'Gato', bug: 'Pulga e carrapato', pill: 'Remédio', bone: 'Osso / petisco', toy: 'Brinquedo', bed: 'Caminha',
  bird: 'Ave', horse: 'Cavalo', cow: 'Gado', fish: 'Peixe', leaf: 'Planta e jardim', seed: 'Semente', tool: 'Ferramenta', bag: 'Saco de ração', tag: 'Outros'
};
// Mapa id → nome das categorias de partida (o que estiver salvo no portal vale mais; ver categories.js).
export const SITE_CATEGORIES = {
  'racao-caes': 'Ração para cães',
  'racao-gatos': 'Ração para gatos',
  antiparasitario: 'Antipulgas e carrapatos',
  medicamentos: 'Medicamentos',
  petiscos: 'Petiscos',
  brinquedos: 'Brinquedos',
  'cama-banheiro': 'Cama e banheiro'
};
export const SITE_PETS = { cao: 'Cão', gato: 'Gato', ambos: 'Cão e gato' };
export const SITE_UNITS = { kg: 'kg', un: 'unidade(s)', comp: 'comprimido(s)' };
export const SITE_TAGS = ['', 'Mais pedido', 'Novo', 'Oferta'];

// Identificador amigável para URL (ex.: "Ração Gatos 10 kg" -> "racao-gatos-10-kg").
export function slugify(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'produto';
}

// Preço que vale hoje no canal (promoção só dentro do período).
export function currentPrice(channel, promoStart, promoEnd, todayISO) {
  const promoOn = channel.promoPrice && promoStart && promoEnd && todayISO >= promoStart && todayISO <= promoEnd;
  return { price: channel.price, promoPrice: promoOn ? channel.promoPrice : null, promoEnds: promoOn ? promoEnd : null };
}

// ---------------------------------------------------------------------------
// Integrações
// ---------------------------------------------------------------------------
export const INTEGRATION_STATUS = {
  not_connected: { label: 'Não ligado', tone: 'muted' },
  awaiting_auth: { label: 'Aguardando autorização', tone: 'warn' },
  connected: { label: 'Funcionando', tone: 'ok' },
  error: { label: 'Com problema', tone: 'danger' }
};
export const INTEGRATIONS = {
  uniplus: { name: 'Sistema da loja (UniPlus)', role: 'De onde vêm os produtos, o estoque e os preços', env: ['UNIPLUS_API_URL'] },
  site: { name: 'Site da loja', role: 'Produtos à venda no site e os pedidos que chegam por lá', env: ['STORE_API_TOKEN', 'STORE_PUBLIC_URL', 'PORTAL_PUBLIC_URL'] },
  shopee: { name: 'Shopee', role: 'Anúncios, preço, estoque e pedidos da Shopee', env: ['SHOPEE_PARTNER_ID', 'SHOPEE_PARTNER_KEY'] },
  mercadolivre: { name: 'Mercado Livre', role: 'Anúncios, preço, estoque e pedidos do Mercado Livre', env: ['MERCADOLIVRE_CLIENT_ID', 'MERCADOLIVRE_CLIENT_SECRET'] },
  ga4: { name: 'Google Analytics', role: 'Quantas pessoas visitam o site e de onde vêm', env: ['GA4_PROPERTY_ID', 'GOOGLE_SERVICE_ACCOUNT_JSON'] },
  googleads: { name: 'Anúncios no Google', role: 'Quanto foi gasto em anúncios no Google e o que trouxe', env: ['GOOGLE_ADS_CUSTOMER_ID', 'GOOGLE_ADS_DEVELOPER_TOKEN', 'GOOGLE_ADS_CLIENT_ID', 'GOOGLE_ADS_CLIENT_SECRET', 'GOOGLE_ADS_REFRESH_TOKEN'] },
  metaads: { name: 'Anúncios no Instagram e Facebook', role: 'Quanto foi gasto em anúncios e quantas pessoas chegaram', env: ['META_AD_ACCOUNT_ID', 'META_ACCESS_TOKEN'] },
  leads: { name: 'Contatos de clientes', role: 'Pessoas que deixam contato no site ou no WhatsApp chegam aqui sozinhas', env: ['LEADS_WEBHOOK_TOKEN'] },
  agent: { name: 'Agente de IA dos anúncios', role: 'Pesquisa fotos e texto dos produtos escolhidos e prepara o anúncio', env: ['ANTHROPIC_API_KEY'] }
};

// ---------------------------------------------------------------------------
// Utilitários de transição
// ---------------------------------------------------------------------------
// `workflow` só importa para a fila de anúncios (quem é `preparer`); as outras tabelas não usam.
export function roleMatches(user, who, { workflow } = {}) {
  if (!user) return false;
  return who.some(w => (w === 'approver' ? canApprove(user) : w === 'preparer' ? isPreparer(user, workflow) : w === user.role));
}

export function availableTransitions(table, current, user, options = {}) {
  return table.filter(t => {
    const from = Array.isArray(t.from) ? t.from : [t.from];
    return from.includes(current) && roleMatches(user, t.who, options);
  });
}

export function findTransition(table, from, to) {
  return table.find(t => (Array.isArray(t.from) ? t.from : [t.from]).includes(from) && t.to === to) || null;
}

// Data de hoje (AAAA-MM-DD) no fuso da operação.
export function todayInSaoPaulo(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
