import crypto from 'crypto'
import { prisma } from '../lib/prisma'
import { sendMessage, type WppCompany } from './whatsapp'
import { sendEmail } from './emailer'
// import de tipo apenas — o módulo em si é carregado sob demanda em dispatchMl,
// porque mercadolivre → routes/bling → notifier fecha um ciclo de importação
import type { MlCompany } from './mercadolivre'
import { linkDoPortal } from './portal'

// Mensagem pós-venda do ML: o próprio ML corta em 350 caracteres
// (`seller_max_message_length`) e devolve 400 acima disso.
// O mesmo número está em `ML_MSG_MAX_CHARS` (mercadolivre.ts). Ficam separados de
// propósito: importar o VALOR de lá fecharia o ciclo de importação descrito acima — o
// tipo é importado sem carregar o módulo, uma constante não.
const ML_LIMITE_TEXTO = 350

// Fecho das mensagens de despacho no chat do ML, com o link do nosso portal de rastreio.
// Decisão do José (23/11/2026): o link é do nosso próprio rastreio e vai na mensagem.
const rastreioMl = (senderCnpj: string | null) => ` Para rastrear, acesse ${portalDoPedido(senderCnpj)} e informe seu CPF ou CNPJ.`

// Atraso só vira aviso a partir daqui — atrasos curtos costumam se resolver sozinhos
export const ATRASO_MIN_DIAS = 3
// NF antiga não gera aviso retroativo (rastreio pode estar desatualizado)
export const CARRIER_NOTIFY_MAX_AGE_DAYS = 60

// Insere " - " entre o código do evento (CAIXA ALTA) e a descrição
// Ex: "SAIDA DE UNIDADESaida da unidade X" → "SAIDA DE UNIDADE - Saida da unidade X"
export function formatTrackingText(text: string): string {
  if (!text) return text
  return text
    .replace(/([A-ZÁÉÍÓÚÀÂÊÔÃÕÇ]{3,})([A-ZÁÉÍÓÚÀÂÊÔÃÕÇ(0-9])/, '$1 - $2')
    .replace(/\)\s+([A-Z][a-záéíóúàâêôãõç])/, ') - $1')
}

// Verifica se o evento é de entrega
function isDeliveryEvent(text: string): boolean {
  const t = text.toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  // "OBJETO NAO ENTREGUE", "SERA ENTREGUE": negativa ou futuro não é entrega (senão sai "ENTREGUE" indevido ao cliente)
  if (/\b(NAO|SERA|AINDA NAO)( FOI)? ENTREGUE/.test(t)) return false
  return t.includes('ENTREGUE') || t.includes('ENTREGA REALIZADA') || t.includes('ENTREGA EFETUADA') || t.includes('MERCADORIA ENTREGUE')
}

// Variações vistas nas transportadoras (SSW: "SAIDA PARA ENTREGA", Braspress: "Em rota de Entrega")
const OUT_FOR_DELIVERY_KEYWORDS = ['SAIDA PARA ENTREGA', 'SAIU PARA ENTREGA', 'EM ROTA DE ENTREGA', 'SAIU PARA ENTREGAR']

// Verifica se a carga saiu para entrega ao destinatário (último trecho)
export function isOutForDeliveryEvent(text: string): boolean {
  const t = text.toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  return OUT_FOR_DELIVERY_KEYWORDS.some((kw) => t.includes(kw))
}

// CNPJ das empresas → instância WhatsApp
const SENDER_TO_WPP: Record<string, WppCompany> = {
  '47715256000149': 'avic',     // AVIC
  '54695386000122': 'agro',     // AGROGRANJA
  // Equipage não tem WhatsApp — vai por email
}

// Portal de rastreio da empresa que emitiu a nota (a EQUI, fora desta lista, usa o da AVIC)
function portalDoPedido(senderCnpj: string | null): string {
  return linkDoPortal(senderCnpj ? SENDER_TO_WPP[senderCnpj.replace(/\D/g, '')] : null)
}

// Assinatura de email por empresa (logo + sites)
interface CompanySignature {
  logo: string
  sites: { label: string; url: string }[]
}

const COMPANY_SIGNATURE: Record<string, CompanySignature> = {
  '47715256000149': { // AVIC
    logo: 'https://cdn.awsli.com.br/2599/2599142/arquivos/logo-jpg.png',
    sites: [
      { label: 'avicventiladores.com.br', url: 'http://avicventiladores.com.br' },
      { label: 'avicswine.com.br', url: 'http://avicswine.com.br' },
    ],
  },
  '54695386000122': { // AGROGRANJA
    logo: 'https://cdn.awsli.com.br/2599/2599142/arquivos/logomarca.jpg',
    sites: [{ label: 'agrogranja.com.br', url: 'http://agrogranja.com.br' }],
  },
  '56633474000125': { // EQUIPAGE
    logo: 'https://cdn.awsli.com.br/2599/2599142/arquivos/logo-jpg.jpg',
    sites: [{ label: 'equipageimport.com.br', url: 'http://equipageimport.com.br' }],
  },
}

function buildSignature(senderCnpj: string | null): string {
  const sig = senderCnpj ? COMPANY_SIGNATURE[senderCnpj.replace(/\D/g, '')] : undefined
  if (!sig) return ''
  const sitesHtml = sig.sites
    .map(s => `<a href="${s.url}" style="color:#1d4ed8;text-decoration:none">${s.label}</a>`)
    .join(' &nbsp;|&nbsp; ')
  return `
  <table cellpadding="0" cellspacing="0" border="0" align="left" style="margin-top:28px;border-top:1px solid #e5e7eb;padding-top:16px;font-family:Arial,sans-serif;text-align:left">
    <tr>
      <td style="padding-right:16px;vertical-align:middle;text-align:left">
        <img src="${sig.logo}" alt="logo" style="max-height:67px;max-width:192px;display:block">
      </td>
      <td style="vertical-align:middle;border-left:2px solid #e5e7eb;padding-left:16px;text-align:left">
        <div style="font-weight:bold;color:#111;font-size:14px">Dionísio</div>
        <div style="color:#555;font-size:13px">Departamento de Logística</div>
        <div style="font-size:12px;margin-top:4px">${sitesHtml}</div>
      </td>
    </tr>
  </table>`
}

// Valida celular brasileiro — aceita ambos os formatos (com ou sem dígito 9 extra)
// A normalização dos dois formatos é feita no sendMessage via normalizeBrPhone
function isMobilePhone(digits: string): boolean {
  if (!digits) return false
  const d = digits.replace(/\D/g, '')
  const local = d.startsWith('55') ? d.slice(2) : d
  if (local.length === 11) return true  // DDD + 9 + 8 dígitos (formato novo)
  if (local.length === 10) return true  // DDD + 8 dígitos (formato antigo sem 9)
  return false
}

// Telefone do cliente em formato legível para quem vai ligar
function formatPhoneBr(raw: string | null | undefined): string {
  const d = (raw ?? '').replace(/\D/g, '')
  const local = d.startsWith('55') && d.length > 11 ? d.slice(2) : d
  if (local.length === 11) return `(${local.slice(0, 2)}) ${local.slice(2, 7)}-${local.slice(7)}`
  if (local.length === 10) return `(${local.slice(0, 2)}) ${local.slice(2, 6)}-${local.slice(6)}`
  return local || 'não informado no cadastro'
}

// Garante o formato 55DDDNUMERO para o WhatsApp
function toWhatsAppNumber(digits: string): string {
  const d = digits.replace(/\D/g, '')
  if (d.startsWith('55')) return d
  return '55' + d
}

function hashEvent(orderId: string, eventText: string): string {
  return crypto.createHash('sha256').update(`${orderId}:${eventText}`).digest('hex').slice(0, 16)
}

function formatDate(iso: string | Date | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return d.toLocaleDateString('pt-BR')
}

function formatDateTime(iso: string | Date | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return `${d.toLocaleDateString('pt-BR')} às ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
}

// Verifica se já enviou alguma notificação para esse pedido HOJE
async function sentToday(orderId: string): Promise<boolean> {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const count = await prisma.orderNotification.count({
    where: { orderId, success: true, sentAt: { gte: today } },
  })
  return count > 0
}

// Verifica se esse evento já foi notificado COM SUCESSO (deduplicação)
// Falhas não bloqueiam — permite reenvio quando o WhatsApp voltar a conectar
/**
 * Marca um evento de rastreio como já tratado SEM avisar o cliente (canal SEM_AVISO). Usado quando o código de
 * rastreio chega para uma nota antiga: o próximo evento deixa de ser o "primeiro" e não sai aviso atrasado.
 */
export async function registrarSemAviso(orderId: string, eventText: string): Promise<void> {
  const eventHash = hashEvent(orderId, eventText)
  if (await alreadyNotified(orderId, eventHash)) return
  await saveNotification(orderId, eventHash, 'SEM_AVISO', true, undefined, eventText)
}

async function alreadyNotified(orderId: string, eventHash: string): Promise<boolean> {
  const existing = await prisma.orderNotification.findFirst({
    where: { orderId, eventHash, success: true },
  })
  return !!existing
}

async function saveNotification(
  orderId: string,
  eventHash: string,
  channel: string,
  success: boolean,
  recipient?: string,
  eventText?: string,
  error?: string
) {
  // upsert: se já existe registro (ex: falha anterior), sobrescreve — permite que
  // um reenvio bem-sucedido substitua um registro de falha
  try {
    await prisma.orderNotification.upsert({
      where: { orderId_eventHash: { orderId, eventHash } },
      update: { channel, success, recipient: recipient ?? null, eventText: eventText ?? null, error: error ?? null, sentAt: new Date() },
      create: { orderId, eventHash, channel, success, recipient: recipient ?? null, eventText: eventText ?? null, error: error ?? null },
    })
  } catch {
    // conflito em paralelo — ignora
  }
}

/**
 * Nome da transportadora como o cliente reconhece. Nas enviadas pela Frenet, o nome da nota pode ser o da própria
 * Frenet (LITHIUM SOFTWARE LTDA): o serviço diz quem leva (JTE_* = J&T; código numérico = Correios).
 * Nas demais, o nome cadastrado sem "LTDA", "S/A", "EIRELI", "ME".
 */
export function nomeTransportadoraCliente(nome: string | null | undefined, servicoFrenet?: string | null): string | null {
  if (servicoFrenet?.startsWith('JTE')) return 'J&T Express'
  if (servicoFrenet && /^\d/.test(servicoFrenet)) return 'Correios'
  if (!nome) return null
  // a própria Frenet (LITHIUM SOFTWARE) não é quem entrega: sem o serviço, melhor não dizer o nome
  if (/LITHIUM/i.test(nome)) return null
  const limpo = nome.replace(/\bS\.\s?A\.?(?=\s|$)/gi, '').replace(/\b(LTDA|S\/?A|EIRELI|ME|EPP)\b\.?/gi, '').replace(/[\s.,-]+$/, '').replace(/\s{2,}/g, ' ').trim()
  return limpo || null
}

function buildWhatsAppMessage(order: {
  orderNumber: string
  nfNumber: string | null
  customerName: string
  estimatedDelivery: Date | null
  lastTracking: string | null
  transportadora?: string | null
  senderCnpj: string | null
}, isFirstToday: boolean, isFirstEver: boolean): string {
  const evento = formatTrackingText(order.lastTracking ?? '')
  const previsao = order.estimatedDelivery ? formatDate(order.estimatedDelivery) : null
  const delivered = isDeliveryEvent(evento)

  const rodape = `\nPara acompanhar o rastreio, basta acessar o link:\n${portalDoPedido(order.senderCnpj)}\n\nE digitar o seu CPF ou CNPJ.\nAgradecemos a preferência. 🙏`

  if (delivered) {
    return `*ENTREGUE* ✅\nOlá, ${order.customerName.split(' ')[0]}! Que ótima notícia! 🎉\n\nSua encomenda chegou ao destino.\n\nEsperamos que tudo esteja conforme o pedido. Qualquer dúvida, estamos à disposição.\n\nAgradecemos a preferência! 🙏`
  }

  if (isFirstEver) {
    // Primeiro evento de rastreio = CT-e emitido = ENVIADO
    // Texto 100% nosso (não expõe o evento técnico cru da transportadora)
    let body = `*ENVIADO* 🚚\nOlá, ${order.customerName.split(' ')[0]}! Seu pedido foi despachado e já está a caminho. 📦`
    if (order.transportadora) body += `\n\n🚛 Transportadora: ${order.transportadora}`
    if (previsao) body += `${order.transportadora ? '\n' : '\n\n'}📅 Previsão de entrega: ${previsao}.`
    body += rodape
    return body
  }

  if (isFirstToday) {
    return `Olá, tudo bem? Seu pedido teve uma atualização:\n${evento}${rodape}`
  }

  return `Oi, eu novamente, Seu pedido teve uma atualização:\n${evento}${rodape}`
}

function buildEmailHtml(order: {
  orderNumber: string
  nfNumber: string | null
  customerName: string
  senderCnpj: string | null
  estimatedDelivery: Date | null
  lastTracking: string | null
  transportadora?: string | null
}, isFirstEver: boolean): string {
  const nf = order.nfNumber ? String(parseInt(order.nfNumber, 10)) : order.orderNumber
  const evento = formatTrackingText(order.lastTracking ?? '')
  const previsao = order.estimatedDelivery ? formatDate(order.estimatedDelivery) : null
  const delivered = isDeliveryEvent(evento)

  const titulo = delivered ? 'Encomenda entregue! ✅' : isFirstEver ? 'Pedido enviado 🚚' : 'Atualização do pedido'
  const borderColor = delivered ? '#16a34a' : '#1d4ed8'
  const primeiroNome = order.customerName.split(' ')[0]

  return `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;max-width:600px;margin:0;padding:20px;color:#333;text-align:left">
  <h2 style="color:${borderColor}">${titulo}</h2>
  <p>Olá, ${primeiroNome}${delivered ? '! Que ótima notícia! 🎉' : '!'}</p>
  ${delivered
    ? `<p>Sua encomenda chegou ao destino.</p>
  <p>Esperamos que tudo esteja conforme o pedido. Qualquer dúvida, estamos à disposição.</p>`
    : `<p>Seu pedido <strong>NF ${nf}</strong> foi despachado e já está a caminho. 📦</p>
  ${order.transportadora && isFirstEver ? `<p>🚛 <strong>Transportadora:</strong> ${order.transportadora}</p>` : ''}
  ${previsao && isFirstEver ? `<p>📅 <strong>Previsão de entrega:</strong> ${previsao}</p>` : ''}
  <p>Para acompanhar o rastreio:<br>
    <a href="${portalDoPedido(order.senderCnpj)}" style="color:#1d4ed8">${portalDoPedido(order.senderCnpj)}</a><br>
    Digite seu CPF ou CNPJ.
  </p>`}
  <p style="color:#64748b;font-size:13px">Agradecemos a preferência! 🙏</p>
  ${buildSignature(order.senderCnpj)}
</body>
</html>`
}

// ─── Helpers de envio ───────────────────────────────────────────────────────

// Texto da mensagem pós-venda do ML: junta os espaços e respeita o limite de caracteres.
function textoMl(texto: string): string {
  const t = texto.replace(/\s+/g, ' ').trim()
  return t.length <= ML_LIMITE_TEXTO ? t : t.slice(0, ML_LIMITE_TEXTO - 1).trimEnd() + '…'
}

/** Mensagem para o chat do ML. `soEntregaNossa`: só vai em ME1 e "combinar entrega". */
interface AvisoMl {
  texto: string
  soEntregaNossa?: boolean
}

/**
 * A entrega é nossa (ME1 ou "combinar entrega")?
 *
 * FATURADO e ENTREGUE só saem nessas duas: nelas o ML não tem envio nenhum para acompanhar,
 * então quem não avisar o comprador deixa ele sem notícia. No ME2 a etiqueta é do ML e quem
 * informa é ele — repetir ali seria mensagem a mais. (José, 03/12/2026.)
 *
 * Quando o pedido já foi vinculado, a resposta sai do próprio banco, sem gastar chamada:
 * `mlSemEnvio` é a combinada e `mlShipmentId` só é gravado para ME1 (mlEnvios.ts). Antes do
 * vínculo — o caso do faturamento, que acontece minutos depois da venda — pergunta ao ML.
 *
 * `null` = não deu para saber; quem chama não envia nada.
 */
async function entregaNossa(venda: {
  mlOrderId: string | null
  mlCompany: string | null
  mlShipmentId: string | null
  mlSemEnvio: boolean
}): Promise<boolean | null> {
  if (venda.mlSemEnvio || venda.mlShipmentId) return true
  if (!venda.mlOrderId || !venda.mlCompany) return null
  const { logisticaDaVenda } = await import('./mlEnvios')
  const logistica = await logisticaDaVenda(venda.mlCompany as MlCompany, venda.mlOrderId)
  return logistica === null ? null : logistica !== 'outra'
}

/**
 * Venda do Mercado Livre: o anexo Marketplace dos Termos do ML (cl. 3.b) proíbe
 * comunicação com o comprador por qualquer meio que não seja o serviço de mensagens
 * do próprio ML. Então nada sai por WhatsApp nem por e-mail nessas vendas.
 *
 * O que agrega — o rastreio da transportadora, que o ML não tem — vai pela mensagem
 * pós-venda do ML. Faturamento e entrega o próprio ML já avisa, e para esses não
 * mandamos nada (o chamador simplesmente não passa `mlMessage`).
 *
 * Retorna true quando o pedido é do ML — nesse caso o chamador não deve seguir para
 * WhatsApp/e-mail, mesmo que o envio pelo ML tenha falhado.
 */
async function dispatchMl(
  orderId: string,
  eventHash: string,
  aviso: AvisoMl | undefined,
  eventText?: string
): Promise<boolean> {
  const venda = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      orderNumber: true, mlOrderId: true, mlCompany: true,
      mlShipmentId: true, mlSemEnvio: true,
    },
  })
  if (!venda?.mlOrderId) return false

  if (!aviso) {
    console.log(`[Notifier] 🟡 ${venda.orderNumber}: venda do ML — aviso não enviado (o ML já informa)`)
    return true
  }
  const mlMessage = aviso.texto
  // Sem empresa do ML não há conversa para responder — é o caso da venda de OUTRO
  // marketplace (Shopee), que nasce travada de propósito (bling.ts). Não é falha e não
  // adianta tentar de novo: fecha como SEM_AVISO, senão volta em toda rodada de reenvio.
  // Vem antes da pergunta da logística para não gastar chamada do ML à toa.
  if (!venda.mlCompany) {
    console.log(`[Notifier] 🟡 ${venda.orderNumber}: venda de marketplace sem canal de mensagem — nada enviado`)
    await saveNotification(orderId, eventHash, 'SEM_AVISO', true, venda.mlOrderId, eventText,
      'venda de marketplace sem conversa para responder')
    return true
  }
  if (aviso.soEntregaNossa) {
    const nossa = await entregaNossa(venda)
    if (nossa === null) {
      // não dá para saber a logística agora: ficar calado é melhor do que escrever na
      // venda errada. Fica como falha, então o reenvio pela tela de Logs tenta de novo.
      await saveNotification(orderId, eventHash, 'ML_MENSAGEM', false, venda.mlOrderId, eventText,
        'não consegui saber a logística da venda no ML')
      console.log(`[Notifier] ⚠️ ${venda.orderNumber}: logística do ML desconhecida — nada enviado`)
      return true
    }
    if (!nossa) {
      // ME2: a etiqueta é do ML e quem avisa é ele. Fecha como SEM_AVISO — sem isso o
      // pedido não grava nada, volta em cada rodada de reenvio e de "faturados em lote",
      // e cada volta gasta chamada do ML (a conta já foi bloqueada uma vez).
      await saveNotification(orderId, eventHash, 'SEM_AVISO', true, venda.mlOrderId, eventText,
        'entrega do próprio Mercado Livre — quem avisa o comprador é ele')
      console.log(`[Notifier] 🟡 ${venda.orderNumber}: venda do ML com entrega do próprio ML — quem avisa é ele`)
      return true
    }
  }

  try {
    const { mlConversaResponder } = await import('./mercadolivre')
    await mlConversaResponder(venda.mlCompany as MlCompany, venda.mlOrderId, textoMl(mlMessage))
    await saveNotification(orderId, eventHash, 'ML_MENSAGEM', true, venda.mlOrderId, eventText)
    console.log(`[Notifier] 💬 ML → ${venda.orderNumber}`)
  } catch (err) {
    // Conversa fechada pelo ML (venda cancelada, reembolso, reclamação) ou moderação:
    // registra e segue — não é motivo para quebrar o ciclo de rastreio.
    const motivo = err instanceof Error ? err.message : String(err)
    await saveNotification(orderId, eventHash, 'ML_MENSAGEM', false, venda.mlOrderId, eventText, motivo)
    console.log(`[Notifier] ⚠️ ML → ${venda.orderNumber}: ${motivo}`)
  }
  return true
}

async function dispatch(
  orderId: string,
  eventHash: string,
  subject: string,
  wppMessage: string,
  emailHtml: string,
  contact: { phone: string | null; email: string | null; senderCnpj: string | null },
  eventText?: string,
  aviso?: AvisoMl
): Promise<void> {
  // Venda do ML nunca sai por WhatsApp/e-mail — ver dispatchMl
  if (await dispatchMl(orderId, eventHash, aviso, eventText)) return

  const phone = contact.phone?.replace(/\D/g, '') ?? ''
  const wppCompany = contact.senderCnpj ? SENDER_TO_WPP[contact.senderCnpj.replace(/\D/g, '')] : undefined
  let notified = false

  if (phone && isMobilePhone(phone) && wppCompany) {
    const wppNumber = toWhatsAppNumber(phone)
    const result = await sendMessage(wppCompany, wppNumber, wppMessage)
    if (result.ok) {
      await saveNotification(orderId, eventHash, 'WHATSAPP', true, wppNumber, eventText)
      notified = true
    } else {
      await saveNotification(orderId, eventHash, 'WHATSAPP', false, wppNumber, eventText, result.error)
    }
  }

  if (!notified && contact.email) {
    const result = await sendEmail(contact.email, subject, emailHtml, contact.senderCnpj)
    if (result.ok) {
      await saveNotification(orderId, eventHash, 'EMAIL', true, contact.email, eventText)
    } else {
      await saveNotification(orderId, eventHash, 'EMAIL', false, contact.email, eventText, result.error)
    }
  }
}

// ─── FATURADO ───────────────────────────────────────────────────────────────

export async function notifyFaturado(order: {
  id: string
  orderNumber: string
  nfNumber: string | null
  customerName: string
  customerEmail: string | null
  customerPhone: string | null
  senderCnpj: string | null
  linkDanfe: string | null
  nfIssuedAt: Date | null
}): Promise<void> {
  const eventHash = hashEvent(order.id, 'FATURADO')
  if (await alreadyNotified(order.id, eventHash)) return

  const nf = order.nfNumber ? String(parseInt(order.nfNumber, 10)) : order.orderNumber
  const linkLine = order.linkDanfe ? `\n\n📄 Segue o link da sua Nota Fiscal:\n${order.linkDanfe}` : ''

  const primeiroNome = order.customerName.split(' ')[0]
  const wppMessage = `*FATURADO* 🧾\nOlá, ${primeiroNome}!\n\nSeu pedido NF ${nf} foi faturado.${linkLine}\n\nAgradecemos a preferência. 🙏`

  const emailHtml = `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;max-width:600px;margin:0;padding:20px;color:#333;text-align:left">
  <h2 style="color:#111">Faturado 🧾</h2>
  <p>Olá, ${primeiroNome}!</p>
  <p>Seu pedido <strong>NF ${nf}</strong> foi faturado.</p>
  ${order.linkDanfe ? `<p>📄 <a href="${order.linkDanfe}" style="color:#1d4ed8">Consulte sua Nota Fiscal aqui</a></p>` : ''}
  <p style="color:#64748b;font-size:13px">Agradecemos a preferência.</p>
  ${buildSignature(order.senderCnpj)}
</body>
</html>`

  // No chat do ML vai sem o link da nota: o ML modera links, e a nota o comprador baixa
  // na própria venda. Só em ME1 e combinada — ver entregaNossa.
  const mlMessage = `Olá, ${primeiroNome}! Seu pedido foi faturado e já está sendo preparado para o envio. 🧾 `
    + `Assim que a transportadora despachar, aviso você por aqui com a previsão de entrega e o rastreio.`

  await dispatch(order.id, eventHash, `Pedido faturado — NF ${nf}`, wppMessage, emailHtml,
    { phone: order.customerPhone, email: order.customerEmail, senderCnpj: order.senderCnpj },
    'FATURADO', { texto: mlMessage, soEntregaNossa: true }
  )
  console.log(`[Notifier] 🧾 FATURADO → ${order.orderNumber}`)
}

export async function notifyOrderUpdate(order: {
  id: string
  orderNumber: string
  nfNumber: string | null
  customerName: string
  customerEmail: string | null
  customerPhone: string | null
  senderCnpj: string | null
  estimatedDelivery: Date | null
  lastTracking: string | null
  lastTrackingAt: Date | null
  /** nome para o cliente (nomeTransportadoraCliente) */
  transportadora?: string | null
  /**
   * o ENVIADO ainda é notícia: é o primeiro rastreio do pedido ou a nota tem até 3 dias. Sem isso (pedido antigo
   * em trânsito, reenvio manual), o primeiro aviso de rastreio não sai — chegaria atrasado ao cliente.
   */
  envioRecente?: boolean
}): Promise<void> {
  if (!order.lastTracking) return

  // ENTREGUE: um hash por PEDIDO, não pelo texto da transportadora. Dois textos diferentes
  // que valem como entrega — acontece na Frenet, onde o status não vem do texto — gerariam
  // dois "sua encomenda foi entregue" na conversa do ML. FATURADO e SAIU PARA ENTREGA já
  // usavam hash fixo. O hash antigo, pelo texto, continua sendo consultado para não
  // reavisar quem recebeu o ENTREGUE antes desta mudança. (Revisão do PR #61.)
  const delivered = isDeliveryEvent(order.lastTracking)
  const eventHash = delivered ? hashEvent(order.id, 'ENTREGUE') : hashEvent(order.id, order.lastTracking)
  if (await alreadyNotified(order.id, eventHash)) return
  if (delivered && (await alreadyNotified(order.id, hashEvent(order.id, order.lastTracking)))) return

  const alreadySentToday = await sentToday(order.id)
  // O FATURADO não conta como aviso de rastreio: sem isso, toda nota que recebia FATURADO perdia o ENVIADO
  // (só chegavam "saiu para entrega" e "entregue" — achado pelo José em 29/11/2026)
  const anyPrior = await prisma.orderNotification.count({
    where: { orderId: order.id, success: true, NOT: { eventHash: hashEvent(order.id, 'FATURADO') } },
  })
  const isFirstEver = anyPrior === 0
  // contando o FATURADO: quem já recebeu algum aviso continua recebendo o ENTREGUE (como antes)
  const nenhumAviso = isFirstEver && (await prisma.orderNotification.count({ where: { orderId: order.id, success: true } })) === 0

  // Pedido já entregue na primeira detecção → não notifica
  if (nenhumAviso && isDeliveryEvent(order.lastTracking)) {
    console.log(`[Notifier] ℹ️ ${order.orderNumber}: já entregue na primeira detecção — ignorado`)
    return
  }

  // Saiu para entrega → avisa o cliente para se preparar (1x por pedido, mesmo que a
  // transportadora saia de novo após tentativa frustrada)
  if (!isDeliveryEvent(order.lastTracking) && isOutForDeliveryEvent(order.lastTracking)) {
    await notifyOutForDelivery(order)
    return
  }

  // Só notifica ENVIADO (primeiro evento) e ENTREGUE — intermediários são ignorados
  // ENVIADO de pedido antigo (em trânsito há dias, FATURADO antes da correção de 29/11/2026): registra sem avisar,
  // e o pedido segue a regra normal (só saiu para entrega e entregue)
  if (isFirstEver && !delivered && !order.envioRecente) {
    await registrarSemAviso(order.id, order.lastTracking)
    console.log(`[Notifier] ℹ️ ${order.orderNumber}: ENVIADO não enviado (pedido antigo — chegaria atrasado)`)
    return
  }
  if (!isFirstEver && !delivered) {
    console.log(`[Notifier] ℹ️ ${order.orderNumber}: evento intermediário — ignorado`)
    return
  }

  const nf = order.nfNumber ? String(parseInt(order.nfNumber, 10)) : order.orderNumber
  const subject = delivered
    ? `Entregue ✅ — NF ${nf}`
    : isFirstEver
      ? `Enviado 🚚 — NF ${nf}`
      : `Atualização do pedido — NF ${nf}`

  const wppMessage = buildWhatsAppMessage(order, !alreadySentToday, isFirstEver)
  const emailHtml = buildEmailHtml(order, isFirstEver)

  const primeiroNome = order.customerName.split(' ')[0]
  const previsao = order.estimatedDelivery ? formatDate(order.estimatedDelivery) : null
  // O ENVIADO vale para qualquer venda do ML: o rastreio da nossa transportadora é algo que
  // o ML não tem. O ENTREGUE só em ME1 e combinada, onde o ML não acompanha a entrega.
  const mlMessage: AvisoMl = delivered
    ? {
        texto: `Olá, ${primeiroNome}! Sua encomenda foi entregue. ✅ `
          + `Esperamos que esteja tudo certo com o seu pedido — qualquer dúvida, é só responder por aqui.`,
        soEntregaNossa: true,
      }
    : {
        texto: `Olá, ${primeiroNome}! Seu pedido foi despachado e já está a caminho. 📦`
          + (order.transportadora ? ` Transportadora: ${order.transportadora}.` : '')
          + (previsao ? ` Previsão de entrega: ${previsao}.` : '')
          + rastreioMl(order.senderCnpj),
      }

  await dispatch(order.id, eventHash, subject, wppMessage, emailHtml,
    { phone: order.customerPhone, email: order.customerEmail, senderCnpj: order.senderCnpj },
    order.lastTracking, mlMessage
  )

  const tag = delivered ? '✅ ENTREGUE' : isFirstEver ? '🚚 ENVIADO' : '📦 Atualização'
  console.log(`[Notifier] ${tag} → ${order.orderNumber}`)
}

// ─── SAIU PARA ENTREGA ──────────────────────────────────────────────────────

async function notifyOutForDelivery(order: {
  id: string
  orderNumber: string
  nfNumber: string | null
  customerName: string
  customerEmail: string | null
  customerPhone: string | null
  senderCnpj: string | null
  lastTracking: string | null
}): Promise<void> {
  const eventHash = hashEvent(order.id, 'SAIU_PARA_ENTREGA')
  if (await alreadyNotified(order.id, eventHash)) return

  const nf = order.nfNumber ? String(parseInt(order.nfNumber, 10)) : order.orderNumber
  const primeiroNome = order.customerName.split(' ')[0]
  const evento = formatTrackingText(order.lastTracking ?? '')

  const wppMessage = `*SAIU PARA ENTREGA* 🚚📍\nOlá, ${primeiroNome}! Seu pedido NF ${nf} teve uma atualização:\n${evento}\n\n`
    + `🏠 Ele deve chegar em breve — por favor, garanta que haja alguém disponível para receber no endereço de entrega.\n\n`
    + `⚠️ *Atenção na hora de receber sua mercadoria:* sempre confira se o número de volumes da nota fiscal confere com o total de volumes a receber. Certifique-se também de que nenhuma embalagem está danificada.\n`
    + `\nPara acompanhar o rastreio, basta acessar o link:\n${portalDoPedido(order.senderCnpj)}\n\nE digitar o seu CPF ou CNPJ.\nAgradecemos a preferência. 🙏`

  const emailHtml = `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;max-width:600px;margin:0;padding:20px;color:#333;text-align:left">
  <h2 style="color:#1d4ed8">Saiu para entrega 🚚</h2>
  <p>Olá, ${primeiroNome}!</p>
  <p>Seu pedido <strong>NF ${nf}</strong> teve uma atualização:<br>${evento}</p>
  <p>🏠 Ele deve chegar em breve — por favor, garanta que haja alguém disponível para receber no endereço de entrega.</p>
  <p style="background:#fef3c7;border-left:4px solid #f59e0b;padding:10px 12px">
    ⚠️ <strong>Atenção na hora de receber sua mercadoria:</strong> sempre confira se o número de volumes da nota fiscal confere com o total de volumes a receber. Certifique-se também de que nenhuma embalagem está danificada.
  </p>
  <p>Para acompanhar o rastreio:<br>
    <a href="${portalDoPedido(order.senderCnpj)}" style="color:#1d4ed8">${portalDoPedido(order.senderCnpj)}</a><br>
    Digite seu CPF ou CNPJ.
  </p>
  <p style="color:#64748b;font-size:13px">Agradecemos a preferência! 🙏</p>
  ${buildSignature(order.senderCnpj)}
</body>
</html>`

  // O alerta de volumes e embalagem vai no ML com o mesmo peso do WhatsApp (José, 03/12/2026):
  // é a única chance do comprador conferir antes de assinar o canhoto. Cabe no limite do ML
  // (323 dos 350 caracteres com um nome de tamanho normal).
  const mlMessage = `Olá, ${primeiroNome}! Seu pedido saiu para entrega e deve chegar em breve. 🚚 `
    + `Garanta que haja alguém no endereço para receber. ⚠️ Atenção na hora de receber sua mercadoria: `
    + `sempre confira se o número de volumes da nota fiscal confere com o total de volumes a receber. `
    + `Certifique-se também de que nenhuma embalagem está danificada.`

  await dispatch(order.id, eventHash, `Saiu para entrega 🚚 — NF ${nf}`, wppMessage, emailHtml,
    { phone: order.customerPhone, email: order.customerEmail, senderCnpj: order.senderCnpj },
    order.lastTracking ?? 'SAIU_PARA_ENTREGA', { texto: mlMessage }
  )
  console.log(`[Notifier] 📍 SAIU PARA ENTREGA → ${order.orderNumber}`)
}

// ─── BATCH ENVIADO (uso único) ───────────────────────────────────────────────
// Mensagem especial para pedidos IN_TRANSIT que nunca foram notificados.
// Inclui data real do envio (shippedAt = emissão do CT-e) e previsão.
export async function notifyBatchEnviado(order: {
  id: string
  orderNumber: string
  nfNumber: string | null
  customerName: string
  customerEmail: string | null
  customerPhone: string | null
  senderCnpj: string | null
  shippedAt: Date | null
  estimatedDelivery: Date | null
}): Promise<void> {
  // Deduplicação — só pula se já enviou COM SUCESSO (falhas permitem reenvio)
  const eventHash = hashEvent(order.id, 'BATCH_ENVIADO')
  const already = await prisma.orderNotification.findFirst({
    where: { orderId: order.id, eventHash, success: true },
  })
  if (already) return

  const nf = order.nfNumber ? String(parseInt(order.nfNumber, 10)) : order.orderNumber
  const primeiroNome = order.customerName.split(' ')[0]
  const dataEnvio = order.shippedAt ? formatDate(order.shippedAt) : null
  const previsao = order.estimatedDelivery ? formatDate(order.estimatedDelivery) : null
  const rodape = `\nPara acompanhar o rastreio, basta acessar o link:\n${portalDoPedido(order.senderCnpj)}\n\nE digitar o seu CPF ou CNPJ.\nAgradecemos a preferência. 🙏`

  const linhaEnvio = dataEnvio
    ? `Seu pedido NF ${nf} foi enviado no dia ${dataEnvio}.`
    : `Seu pedido NF ${nf} já está a caminho.`

  const wppMessage = `*ENVIADO* 🚚\nOlá, ${primeiroNome}!\n\n${linhaEnvio}${previsao ? `\n\n📅 Previsão de entrega: ${previsao}.` : ''}${rodape}`

  const emailHtml = `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;max-width:600px;margin:0;padding:20px;color:#333;text-align:left">
  <h2 style="color:#111">Pedido enviado 🚚</h2>
  <p>Olá, ${primeiroNome}!</p>
  <p>${linhaEnvio}</p>
  ${previsao ? `<p>📅 <strong>Previsão de entrega:</strong> ${previsao}</p>` : ''}
  <p>Para acompanhar o rastreio:<br>
    <a href="${portalDoPedido(order.senderCnpj)}" style="color:#1d4ed8">${portalDoPedido(order.senderCnpj)}</a><br>
    Digite seu CPF ou CNPJ.
  </p>
  <p style="color:#64748b;font-size:13px">Agradecemos a preferência! 🙏</p>
  ${buildSignature(order.senderCnpj)}
</body>
</html>`

  const subject = `Seu pedido foi enviado — NF ${nf}`

  const mlMessage = `Olá, ${primeiroNome}! ${dataEnvio ? `Seu pedido foi enviado no dia ${dataEnvio}.` : 'Seu pedido já está a caminho.'} 📦`
    + (previsao ? ` Previsão de entrega: ${previsao}.` : '')
    + rastreioMl(order.senderCnpj)

  await dispatch(
    order.id, eventHash, subject, wppMessage, emailHtml,
    { phone: order.customerPhone, email: order.customerEmail, senderCnpj: order.senderCnpj },
    'BATCH_ENVIADO', { texto: mlMessage }
  )
  console.log(`[Notifier] 🚚 BATCH_ENVIADO → ${order.orderNumber}${dataEnvio ? ` (enviado em ${dataEnvio})` : ''}`)
}

// ─── Aviso à transportadora (ocorrência / atraso) ────────────────────────────
// Empresa remetente por CNPJ (para o atendente saber de qual empresa é a NF)
const SENDER_LABEL: Record<string, string> = {
  '47715256000149': 'AVIC',
  '54695386000122': 'AGROGRANJA',
  '56633474000125': 'EQUIPAGE',
}

type CarrierAviso = 'OCORRENCIA' | 'ATRASO'

// Envia aviso ao responsável da transportadora — SEMPRE pela instância AVIC.
// Deduplicado: cada pedido recebe no máximo 1 aviso por tipo (ocorrência/atraso).
export async function notifyCarrier(order: {
  id: string
  orderNumber: string
  nfNumber: string | null
  customerName: string
  senderCnpj: string | null
  recipientCnpj: string | null
  estimatedDelivery: Date | null
  lastTracking: string | null
  customerPhone?: string | null   // telefone do cliente vindo do Bling (contato da NF)
  carrier: { name: string; whatsappResponsavel: string | null } | null
}, tipo: CarrierAviso): Promise<{ sent: boolean; reason: string }> {
  const numero = order.carrier?.whatsappResponsavel?.replace(/\D/g, '')
  if (!numero || !isMobilePhone(numero)) return { sent: false, reason: 'sem-whatsapp-valido' }

  const eventHash = hashEvent(order.id, `CARRIER_${tipo}`)
  // Dedup: só envia se ainda não avisou esse tipo com sucesso
  const jaAvisou = await prisma.orderNotification.findFirst({
    where: { orderId: order.id, eventHash, success: true },
  })
  if (jaAvisou) return { sent: false, reason: 'ja-enviado' }

  const nf = order.nfNumber ? String(parseInt(order.nfNumber, 10)) : order.orderNumber
  const empresa = order.senderCnpj ? (SENDER_LABEL[order.senderCnpj.replace(/\D/g, '')] ?? '') : ''
  const evento = order.lastTracking ? formatTrackingText(order.lastTracking) : ''
  const previsao = order.estimatedDelivery ? formatDate(order.estimatedDelivery) : null

  let msg: string
  if (tipo === 'OCORRENCIA') {
    msg = `⚠️ *OCORRÊNCIA* — NF ${nf}${empresa ? ` (${empresa})` : ''}\n\n`
      + `Cliente: ${order.customerName}\n`
      + (evento ? `Evento: ${evento}\n` : '')
      + (previsao ? `Previsão de entrega: ${previsao}\n` : '')
      + `\nPor favor, verificar a situação da entrega.`
  } else {
    const dias = order.estimatedDelivery
      ? Math.floor((Date.now() - new Date(order.estimatedDelivery).setHours(0, 0, 0, 0)) / 86400000)
      : 0
    msg = `⏰ *ENTREGA EM ATRASO* — NF ${nf}${empresa ? ` (${empresa})` : ''}\n\n`
      + `Cliente: ${order.customerName}\n`
      + (previsao ? `Previsão era ${previsao}${dias > 0 ? ` (${dias} dia${dias > 1 ? 's' : ''} de atraso)` : ''}\n` : '')
      + (evento ? `Último evento: ${evento}\n` : '')
      + `\nPor favor, verificar o andamento da entrega.\n`
      + `\n📞 *Contato do cliente:* ${formatPhoneBr(order.customerPhone)}`
  }

  const wppNumber = toWhatsAppNumber(numero)
  const result = await sendMessage('avic', wppNumber, msg) // sempre pela instância AVIC
  // upsert (não create): com create, uma falha anterior deixava o registro preso em
  // success:false — o dedup nunca fechava e o aviso repetia a cada sync, para sempre.
  await prisma.orderNotification.upsert({
    where: { orderId_eventHash: { orderId: order.id, eventHash } },
    update: {
      channel: `CARRIER_${tipo}`, recipient: wppNumber, eventText: order.lastTracking ?? null,
      success: result.ok, error: result.ok ? null : (result.error ?? null), sentAt: new Date(),
    },
    create: {
      orderId: order.id, eventHash, channel: `CARRIER_${tipo}`,
      recipient: wppNumber, eventText: order.lastTracking ?? null,
      success: result.ok, error: result.ok ? null : (result.error ?? null),
    },
  }).catch(() => { /* conflito em paralelo — ignora */ })

  if (result.ok) console.log(`[Notifier] 📨 Transportadora ${order.carrier?.name} avisada (${tipo}) → ${order.orderNumber}`)
  else console.warn(`[Notifier] ⚠️ Falha ao avisar transportadora (${tipo}) ${order.orderNumber}: ${result.error}`)
  return result.ok ? { sent: true, reason: 'ok' } : { sent: false, reason: result.error ?? 'falha-envio' }
}

// Rodada diária de avisos de ATRASO às transportadoras (cron 08:30).
// Antes saía junto do sync de rastreio (a cada 2h), o que enchia o WhatsApp do
// responsável. Ocorrência continua imediata — ali a pressa importa.
export async function notificarAtrasosTransportadora(): Promise<{ enviados: number; pulados: number }> {
  const hoje = new Date(); hoje.setHours(0, 0, 0, 0)
  const limiteAtraso = new Date(hoje.getTime() - ATRASO_MIN_DIAS * 86400000)
  const nfMinima = new Date(Date.now() - CARRIER_NOTIFY_MAX_AGE_DAYS * 86400000)

  const atrasados = await prisma.order.findMany({
    where: {
      status: { in: ['PENDING', 'IN_TRANSIT'] },
      estimatedDelivery: { not: null, lte: limiteAtraso },
      nfIssuedAt: { gte: nfMinima },
      carrier: { whatsappResponsavel: { not: null } },
      tipoEnvio: { not: 'DEVOLUCAO' },   // devolução não gera aviso de atraso à transportadora
    },
    select: {
      id: true, orderNumber: true, nfNumber: true, customerName: true,
      senderCnpj: true, recipientCnpj: true, customerPhone: true,
      estimatedDelivery: true, lastTracking: true,
      carrier: { select: { name: true, whatsappResponsavel: true } },
    },
  })

  let enviados = 0, pulados = 0
  for (const order of atrasados) {
    const r = await notifyCarrier(order, 'ATRASO')
    if (r.sent) { enviados++; await new Promise((res) => setTimeout(res, 800)) }
    else pulados++
  }
  console.log(`[Notifier] Rodada diária de atrasos: ${enviados} aviso(s) enviado(s), ${pulados} já avisado(s)/sem número de ${atrasados.length} pedido(s) atrasado(s)`)
  return { enviados, pulados }
}
