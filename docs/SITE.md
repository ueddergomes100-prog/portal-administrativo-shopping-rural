# Site próprio ↔ portal

A loja saiu da Nuvemshop. O site é o projeto **Site Shopping Rural** (`C:\Projetos\Site Shopping Rural`,
Vite + React, hospedado na Vercel como `shopping-rural`). Ele já tem vitrine, carrinho, checkout e
página do pedido prontos, rodando em **modo demonstração**; tudo que é externo passa por
`src/services/*` e o contrato está no `INTEGRACAO.md` de lá.

O portal fala **nos mesmos formatos do site** (`Product` em `src/data/products.ts`, `Order` em
`src/types/commerce.ts`):

```
UniPlus ──(estoque, preço-base, custo)──▶ PORTAL ──(catálogo /api/catalog)──────────▶ SITE (navegador)
                                            ▲  ▲                                         │
                    andamento do pedido ────┘  └── pedidos, contato, aviso de reposição ─┤
                    (separando, enviado…)          (servidor do site, com token)         ▼
                                                                    SERVIDOR DO SITE (a construir)
                                                                    checkout, gateway, frete, cupom,
                                                                    conta do cliente
Shopee: o portal anuncia e atualiza (docs/INTEGRACOES.md). Mercado Livre: à mão; o portal guarda preço, taxa e link.
```

## Quem faz o quê

| Assunto | Onde fica |
|---|---|
| Quais produtos vão ao site, preço, promoção, texto, fotos, categoria, marca, medida | **Portal** (fila → Publicar no site) |
| Estoque e preço-base | UniPlus → portal |
| Vitrine, carrinho, página do produto e do pedido | Site (pronto) |
| Checkout, cobrança no **gateway**, webhook do gateway, frete, cupom, conta do cliente | **Servidor do site** (a construir — Vercel Functions em `/api` do projeto do site, como o `INTEGRACAO.md` sugere) |
| Andamento do pedido (separando, pronto, enviado com rastreio, entregue) | **Portal** (tela Pedidos) — o site lê |
| Contato, newsletter, aviso de reposição | Site recebe → servidor do site envia ao portal → viram **leads** |

## Variáveis

**No portal** (`.env`):

| Variável | Para quê |
|---|---|
| `STORE_API_TOKEN` | Segredo que o **servidor** do site usa nas chamadas de pedido e avisos. Nunca no navegador. |
| `STORE_PUBLIC_URL` | Endereço do site (link "ver no site"), ex.: `https://shopping-rural.vercel.app` |
| `STORE_PRODUCT_PATH` | Caminho da página do produto. Padrão `/produto/{slug}` (é o do site) |
| `STORE_ALLOWED_ORIGINS` | Origens do site que podem ler o catálogo direto do navegador (CORS), ex.: `https://shopping-rural.vercel.app` |
| `PORTAL_PUBLIC_URL` | Endereço público do portal (URLs das fotos) |

**No servidor do site**: `PORTAL_URL` e `STORE_API_TOKEN` (mesmo valor), mais as chaves do gateway.
No front do site: `VITE_USE_MOCKS=false`.

## Catálogo — público

### `GET /api/catalog` (também `/api/store/catalog`) → `{ products: Product[], categories: Category[], campaign? }`
É a rota que `src/services/catalog.ts` do site já chama. Cada produto:
```json
{
  "id": "…", "sku": "8596", "slug": "racao-quatree-gourmet-caes-adultos-15kg",
  "name": "Ração Quatree Gourmet Cães Adultos", "brand": "Quatree",
  "category": "racao-caes", "pet": "cao",
  "price": 129.9, "compareAt": 140,
  "measure": { "value": 15, "unit": "kg" },
  "image": "https://portal…/api/store/images/produtos/quatree-15kg.webp",
  "weightKg": 15.2, "stock": 18, "tag": "Oferta",
  "short": "Mix de carnes, sem corantes…", "description": "…",
  "specs": [{ "label": "Porte", "value": "Médio e grande" }],
  "images": ["…"], "promoEnds": "2026-11-16", "seo": { "title": "…", "description": "…" },
  "url": "https://…/produto/racao-quatree…", "updatedAt": "…"
}
```
- Em promoção (dentro do período, fuso de São Paulo): `price` = preço promocional e `compareAt` = preço
  normal (riscado), como o site espera. Sem promoção, `compareAt` não vem.
- `tag`: o selo escolhido no portal; se vazio e houver promoção, vem `"Oferta"`.
- `categories`: as categorias do site, **na ordem do menu**, editadas no portal (Ajustes › Categorias do
  site): `[{ "id": "racao-caes", "name": "Ração para cães", "short": "Ração cães", "icon": "dog" }]`.
  `category` do produto é sempre um desses `id`s. Categoria escondida no portal não vem — e os produtos
  dela também não. `icon`: `dog`, `cat`, `bug`, `pill`, `bone`, `toy`, `bed` (os de antes) e os novos
  `bird`, `horse`, `cow`, `fish`, `leaf`, `seed`, `tool`, `bag`, `tag` (o site mostra um genérico para o
  que ainda não desenha). O `id` nunca muda; renomear muda só `name`/`short`.
- Promoções aprovadas no portal (Promoções) entram aqui sozinhas: o anúncio ganha o preço promocional e
  as datas, e `price`/`compareAt` mudam no período.
- `stock` é o do UniPlus. `images`, `promoEnds`, `seo`, `url` são extras (o site ignora o que não usa).
- `campaign` (Ajustes › Campanha do site): a campanha visual que vale **agora** — Black Friday, Natal ou
  Ano Novo. Os preços continuam vindo das Promoções (`price`/`compareAt`); aqui é só topo, destaques e aviso.
  ```json
  { "theme": "black-friday", "enabled": true,
    "startsAt": null, "endsAt": "2026-11-30T23:59:00-03:00",
    "title": "Black Friday Rural", "subtitle": "…", "heroSkus": ["8596", "10275"],
    "popup": { "enabled": true, "sku": "8596", "title": "Oferta imperdível", "text": "Só até domingo" } }
  ```
  - **Ausente** = o dono nunca salvou a tela: o site usa o modo automático dele.
  - `{ "enabled": false }` = salvo, mas nenhuma campanha vale agora (ou desligada): o site **não** liga o
    automático.
  - Com `enabled: true`, `endsAt` sempre vem (contagem regressiva); `startsAt: null` = já vale. Datas em ISO
    com `-03:00`. `theme`: `black-friday` | `natal` | `ano-novo` (o portal não deixa duas ligadas no mesmo
    período e manda só a do momento; o catálogo tem cache de 30 s, então a troca chega em até ~1 min).
  - `title` (≤ 40), `subtitle` (≤ 120), `popup.title` (≤ 60), `popup.text` (≤ 200) só vêm se preenchidos
    (vazio = o site monta). `heroSkus` (≤ 6) e `popup.sku` já vêm filtrados para produtos que estão no site;
    sem eles, o site escolhe os de maior desconto.

### `POST /api/catalog/stock-check` (também `/api/store/catalog/stock-check`)
`{ "items": [{ "productId": "…", "qty": 2 }] }` → `[{ "productId": "…", "requested": 2, "available": 18 }]`

### `GET /api/store/catalog/:slug` → `{ "product": Product }`
Fotos: enviadas pelo portal ficam no Vercel Blob e `image`/`images` já trazem a URL pública.
(`GET /api/store/images/<caminho>` só existe para fotos antigas em `media/`, com o portal rodando na loja.)
O catálogo tem cache de 30 s na CDN — mudança de preço/estoque aparece no site em até ~1 minuto.

## Pedidos — servidor do site → portal (`Authorization: Bearer <STORE_API_TOKEN>`)

### `POST /api/store/orders` — o `Order` do site, como está
Enviar depois de criar a cobrança no gateway (`status: "aguardando_pagamento"`) ou já pago (cartão aprovado).
Mesmo `id` não duplica. Resposta: o `Order` com `status`, `timeline` e `trackingCode` atuais.
O portal **nunca** recebe número de cartão: em `payment` só `method`, `status`, `brand`, `last4`,
`installments`, `gateway`, `gatewayId`.

### `PATCH /api/store/orders/:id` — webhook do gateway confirmou/recusou
`{ "status": "pago", "payment": { "status": "aprovado" } }` ou `{ "status": "cancelado", "payment": { "status": "expirado" } }`.

### `GET /api/store/orders/:id` — andamento para a página `/pedido/:id` e `/api/me/orders`
Devolve o `Order` com a etapa movida pela equipe no portal e o `trackingCode`.
Andamento movido pela equipe (separando, pronto, enviado, entregue) **não volta atrás** se o site
reenviar o pedido; só `cancelado` sobrescreve.

Etapas (iguais às do site): `aguardando_pagamento → pago → separando → pronto_retirada | enviado → entregue`
(ou `cancelado`). No portal: **pago → separando** e **separando → pronto para retirar** (só retirada) ou
**enviado** (exige rastreio, menos motoboy) → **entregue**; cancelar exige motivo (dono/gerente).

## Frete — servidor do site → portal (com o mesmo token)

As regras de frete ficam no portal (**Ajustes › Frete e entrega**); o site só pergunta o preço.

### `POST /api/store/shipping/quote`
Corpo: `{ "cep": "35500001", "items": [{ "sku": "2654", "qty": 1 }], "city": "Divinópolis", "state": "MG" }`
(`city`/`state` são opcionais — mande quando já souber pelo endereço; sem eles o portal descobre pelo CEP
no ViaCEP, e CEP geral de cidade, terminado em 000, não traz cidade). Preço e peso vêm do catálogo do
portal, nunca do corpo.

Resposta: `{ "options": ShippingOption[], "notices": string[], "subtotal": number }`, com
`ShippingOption = { id, label, description, price, days }`:

| `id` | O que é | `days` |
|---|---|---|
| `motoboy` | entrega da loja na cidade do cliente (preço pela tabela da cidade e pelo valor da compra — ex.: R$ 7 abaixo de R$ 70, R$ 5 de R$ 70 em diante; some abaixo do pedido mínimo; grátis a partir do valor definido) | `[0, 0]` = hoje, `[1, 1]` = amanhã… |
| `me-<n>` | transportadora cotada no Melhor Envio (`me-1` Correios PAC, `me-2` SEDEX, `me-17` Mini Envios, `me-3` Jadlog .Package, `me-4` Jadlog .Com) | dias úteis `[mín, máx]`, já com os dias de separação |
| `retirada` | retirar na loja, sem custo | `null` |

`notices` são frases prontas para mostrar no checkout (ex.: "Entrega de motoboy em Divinópolis para compras a
partir de R$ 50,00. Faltam R$ 20,00.", "Motoboy por R$ 5,00 em compras a partir de R$ 70,00.", "Motoboy grátis em
Manhuaçu a partir de R$ 150,00."). A mesma pergunta é respondida da memória por 10 minutos — o site pode
repetir a cotação ao fechar o pedido e conferir que a opção escolhida (`id` e `price`) continua igual.
No pedido (`POST /api/store/orders`), `delivery.method` aceita esses mesmos `id`s.

## Avisos do site → leads (com o mesmo token)

| Rota no portal | Corpo (igual ao do site) | Vira |
|---|---|---|
| `POST /api/store/contact` | `{ name, email, phone?, subject, message }` | lead "Site" com a mensagem |
| `POST /api/store/newsletter` | `{ email }` | lead "Newsletter" |
| `POST /api/store/restock-alerts` | `{ sku, email }` | lead "Avisar quando chegar: <produto>" |

Contato repetido (mesmo e-mail/telefone, lead em aberto) vira comentário no lead existente.

**Filtro de robôs** (`server/services/lead-guard.js`). As 3 rotas aceitam, opcional, `antiBot: { honeypot, elapsedMs }`:
- `honeypot`: o valor de um campo escondido do formulário (gente não vê, robô preenche). Com qualquer texto,
  o portal **descarta** o envio sem guardar e responde `{ ignored: true }` (sucesso, para não ensinar o robô).
- `elapsedMs`: milissegundos entre o formulário aparecer e o envio. Abaixo de 2500 → descartado do mesmo jeito.
- Sem `antiBot`, só vale a segunda camada: contato com cara de robô (Gmail picotado com pontos, e-mail
  descartável, 2+ links na mensagem, link no nome, alfabeto estrangeiro) entra como **Suspeito (robô)**
  (`status: 'spam'`), fora da lista e das contas do portal; a equipe confere e devolve com "Não é robô".
- O site também deve limitar envios por IP (ex.: 5 por hora em cada rota) antes de chamar o portal.

## O que falta construir no projeto do site (servidor)

1. `/api/catalog` e `/api/catalog/stock-check`: repassar ao portal (ou o front lê direto do portal,
   com `STORE_ALLOWED_ORIGINS` liberando o domínio do site).
2. `/api/orders`: recalcular preços pelo catálogo do portal, frete e cupom (`src/lib/pricing.ts`),
   cobrar no gateway, gravar e **enviar ao portal** (`POST /api/store/orders`).
3. Webhook do gateway → `PATCH /api/store/orders/:id` no portal.
4. `/api/orders/:id` e `/api/me/orders`: ler do portal (`GET /api/store/orders/:id`).
5. `/api/contact`, `/api/newsletter`, `/api/restock-alerts`: repassar ao portal.
6. Frete: `/api/shipping/quote` e o recálculo do pedido perguntam ao portal (`POST /api/store/shipping/quote`).
   Cupons e conta do cliente: no próprio site.
7. Na tela **Canais e taxas** do portal, colocar a taxa do gateway no canal "Site próprio".
