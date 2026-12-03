import { Router, Request, Response } from 'express'
import axios from 'axios'
import { prisma } from '../lib/prisma'
import { Prisma, TrackingSystem, type TipoEnvio } from '@prisma/client'
import { notifyFaturado } from '../services/notifier'
import { classificarNota } from '../services/tipoEnvio'
import { ligarNotaAPendencia, completarDocumentoDasPendencias } from '../services/pendenciaEnvios'

const router = Router()
const publicRouter = Router()

// Cache em memória — populado do banco na inicialização via loadTokensFromDB()
const tokens: Record<string, { access_token: string; refresh_token: string }> = {}

// Lock para evitar syncs paralelos (ex: múltiplos restarts do Railway)
let syncRunning = false

type BlingProgressCallback = (data: { company: string; criados: number; ignorados: number; currentNf?: string }) => void

export async function loadTokensFromDB() {
  const rows = await prisma.blingToken.findMany()
  for (const row of rows) {
    tokens[row.companyKey] = { access_token: row.accessToken, refresh_token: row.refreshToken }
  }
  console.log(`[Bling] Tokens carregados do banco: ${rows.map(r => r.companyKey).join(', ') || 'nenhum'}`)
}

async function saveToken(companyKey: string) {
  const t = tokens[companyKey]
  if (!t) return
  await prisma.blingToken.upsert({
    where: { companyKey },
    update: { accessToken: t.access_token, refreshToken: t.refresh_token },
    create: { companyKey, accessToken: t.access_token, refreshToken: t.refresh_token },
  })
}

async function deleteToken(companyKey: string) {
  delete tokens[companyKey]
  await prisma.blingToken.deleteMany({ where: { companyKey } })
}

const BLING_REDIRECT_URI = process.env.BLING_REDIRECT_URI!
const BLING_API = 'https://api.bling.com.br/Api/v3'
const BLING_AUTH_URL = 'https://api.bling.com.br/Api/v3/oauth/authorize'
const BLING_TOKEN_URL = 'https://api.bling.com.br/Api/v3/oauth/token'

// Transportadoras ignoradas no sync (sem API de rastreamento e sem interesse)
const CARRIERS_BLOCKED = ['GARBERG', 'TNT', 'HS MOVERE', 'PAC']

// Configuração das 3 empresas
const COMPANIES: Record<string, { name: string; code: string; cnpj: string; clientId: string; clientSecret: string }> = {
  avic: {
    name: 'Avic',
    code: 'AVIC',
    cnpj: '47.715.256/0001-49',
    clientId: process.env.BLING_AVIC_CLIENT_ID!,
    clientSecret: process.env.BLING_AVIC_CLIENT_SECRET!,
  },
  agrogranja: {
    name: 'Agrogranja',
    code: 'AGRO',
    cnpj: '54.695.386/0001-22',
    clientId: process.env.BLING_AGROGRANJA_CLIENT_ID!,
    clientSecret: process.env.BLING_AGROGRANJA_CLIENT_SECRET!,
  },
  equipage: {
    name: 'Equipage',
    code: 'EQUI',
    cnpj: '56.633.474/0001-25',
    clientId: process.env.BLING_EQUIPAGE_CLIENT_ID!,
    clientSecret: process.env.BLING_EQUIPAGE_CLIENT_SECRET!,
  },
}


// Empresas configuradas (visão somente leitura para outros módulos, ex.: separação)
export function listarEmpresasBling() {
  return Object.entries(COMPANIES).map(([key, c]) => ({
    key,
    name: c.name,
    code: c.code,
    cnpj: c.cnpj.replace(/\D/g, ''),
    connected: !!tokens[key],
  }))
}

// Busca uma NF direto no Bling pelo número, paginando a listagem (não há filtro por
// número na API v3). Usado pelo lookup de pendências — cobre NFs que não entram no
// painel (ex: Mercado Envios, sem transportadora rastreável).
export interface NfBlingResult {
  companyKey: string
  companyCode: string
  blingId: number
  numero: string
  customerName: string
  customerEmail: string | null
  customerPhone: string | null
  senderCnpj: string
  recipientCnpj: string | null
  nfValue: number | null
  nfIssuedAt: string | null
}

export async function buscarNfNoBling(numero: string, companyKey?: string, maxDias = 180): Promise<NfBlingResult[]> {
  const alvo = String(parseInt(numero, 10))
  if (!alvo || alvo === 'NaN') return []

  const keys = companyKey
    ? (tokens[companyKey] ? [companyKey] : [])
    : Object.keys(COMPANIES).filter((key) => !!tokens[key])

  const dataInicio = new Date()
  dataInicio.setDate(dataInicio.getDate() - maxDias)
  const dataInicioStr = dataInicio.toISOString().slice(0, 10)

  const encontrados: NfBlingResult[] = []
  for (const key of keys) {
    const company = COMPANIES[key]
    let pagina = 1
    while (true) {
      const data = (await blingGet(key, `/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${dataInicioStr}`)) as BlingListResponse
      const nfes: BlingNFe[] = data?.data ?? []
      if (nfes.length === 0) break
      const found = nfes.find((n) => String(parseInt(String(n.numero), 10)) === alvo)
      if (found) {
        encontrados.push({
          companyKey: key,
          companyCode: company.code,
          blingId: found.id,
          numero: alvo,
          customerName: found.contato?.nome ?? 'Cliente não informado',
          customerEmail: found.contato?.email ?? null,
          customerPhone: found.contato?.telefone?.replace(/\D/g, '') || null,
          senderCnpj: company.cnpj.replace(/\D/g, ''),
          recipientCnpj: (found.contato?.numeroDocumento ?? found.destinatario?.numeroDocumento)?.replace(/\D/g, '') || null,
          nfValue: found.valor ?? null,
          nfIssuedAt: found.dataEmissao ?? null,
        })
        break
      }
      if (nfes.length < 100) break
      pagina++
    }
  }
  return encontrados
}

// Busca o número da NF pelo "número da loja" (id do pedido ou do pack no marketplace).
// A listagem de NFs não filtra por numeroLoja, mas os PEDIDOS DE VENDA carregam esse
// campo (no ML, o pack_id). Caminho: pagina pedidos → acha numeroLoja → detalhe traz
// notaFiscal.id → busca o número da NF. Usado para vincular reclamações ML à NF.
export async function buscarNfPorNumeroLoja(companyKey: string, numerosLoja: string[], maxDias = 90): Promise<string | null> {
  if (!tokens[companyKey]) return null
  const alvos = new Set(numerosLoja.filter(Boolean))
  if (alvos.size === 0) return null

  const dataInicio = new Date()
  dataInicio.setDate(dataInicio.getDate() - maxDias)
  const dataInicioStr = dataInicio.toISOString().slice(0, 10)

  type PedidoVenda = { id: number; numeroLoja?: string | number }
  try {
    for (let pagina = 1; pagina <= 15; pagina++) {
      const data = (await blingGet(companyKey, `/pedidos/vendas?pagina=${pagina}&limite=100&dataInicial=${dataInicioStr}`)) as { data?: PedidoVenda[] }
      const pedidos = data?.data ?? []
      if (pedidos.length === 0) break
      const found = pedidos.find((p) => alvos.has(String(p.numeroLoja ?? '')))
      if (found) {
        const det = (await blingGet(companyKey, `/pedidos/vendas/${found.id}`)) as { data?: { notaFiscal?: { id?: number } } }
        const nfId = det?.data?.notaFiscal?.id ?? 0
        if (!nfId) return null // pedido ainda sem NF emitida
        const nfe = (await blingGet(companyKey, `/nfe/${nfId}`)) as { data?: { numero?: number | string } }
        return nfe?.data?.numero != null ? String(nfe.data.numero) : null
      }
      if (pedidos.length < 100) break
    }
  } catch { /* melhor seguir sem NF do que quebrar o sync de reclamações */ }
  return null
}

// Caminho DIRETO do nº da NF até o pedido da loja (no ML, o order/pack id): o detalhe da
// NF-e no Bling traz `numeroPedidoLoja`. Dois GETs, sem varrer listagem de pedidos.
/**
 * numeroPedidoLoja da NF (id do pedido no marketplace).
 *
 * `ok:false` = não deu para saber (sem token, rede, 429 do Bling). Quem chama NÃO pode
 * tratar isso como "não é venda do ML": antes essa confusão fazia vendas ME1 legítimas
 * serem descartadas e ficarem 12h fora da fila de vínculo.
 */
export async function consultarNumeroPedidoLoja(
  companyKey: string,
  nfNumero: string,
): Promise<{ ok: boolean; numero: string | null }> {
  if (!tokens[companyKey]) return { ok: false, numero: null }
  try {
    const lista = (await blingGet(companyKey, `/nfe?numero=${encodeURIComponent(nfNumero)}`)) as {
      data?: { id: number; numero?: string }[]
    }
    const achada = (lista?.data ?? []).find((n) => String(n.numero ?? '') === String(nfNumero))
      ?? lista?.data?.[0]
    if (!achada?.id) return { ok: true, numero: null }   // NF não existe no Bling: conclusivo
    const det = (await blingGet(companyKey, `/nfe/${achada.id}`)) as {
      data?: { numeroPedidoLoja?: string | number }
    }
    const npl = det?.data?.numeroPedidoLoja
    return { ok: true, numero: npl ? String(npl) : null }
  } catch {
    return { ok: false, numero: null }
  }
}

/** CPF/CNPJ do cliente de uma NF de venda no Bling (só dígitos), pela empresa emitente; null se não achar */
async function documentoDoClienteNaNf(
  venda: { nfNumero: string | null; pedidosMl: string[] }, senderCnpj: string,
): Promise<string | null> {
  const companyKey = Object.keys(COMPANIES).find((k) => COMPANIES[k].cnpj.replace(/\D/g, '') === senderCnpj && tokens[k])
  if (!companyKey) return null
  const alvo = venda.nfNumero ? String(parseInt(venda.nfNumero, 10)) : null
  // do mais certeiro ao menos: pelo pedido do ML (número da loja na NF), depois pelo número da NF com e sem zeros
  const consultas = [
    ...venda.pedidosMl.map((id) => `/nfe?numeroLoja=${encodeURIComponent(id)}`),
    ...(alvo ? [...new Set([alvo.padStart(6, '0'), alvo])].map((n) => `/nfe?numero=${n}`) : []),
  ]
  for (const consulta of consultas) {
    const lista = (await blingGet(companyKey, consulta)) as BlingListResponse
    // pelo número da loja vale a NF que vier; pelo número da NF, só a de número igual
    const nf = (lista?.data ?? []).find((n) => consulta.includes('numeroLoja') || String(parseInt(String(n.numero), 10)) === alvo)
    const documento = nf?.contato?.numeroDocumento?.replace(/\D/g, '')
    if (documento) return documento
  }
  return null
}

export async function numeroPedidoLojaDaNf(companyKey: string, nfNumero: string): Promise<string | null> {
  return (await consultarNumeroPedidoLoja(companyKey, nfNumero)).numero
}

// Versão em LOTE do anterior: recebe vários numeroLoja e devolve {numeroLoja → nº da NF}.
// Usada pelo ME1 (services/mlEnvios): varre a listagem de pedidos UMA vez e só busca o
// detalhe dos pedidos que casaram — ME1 são poucas vendas, então sai barato.
export async function buscarNfsPorNumerosLoja(
  companyKey: string,
  numerosLoja: string[],
  maxDias = 90,
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!tokens[companyKey]) return out
  const alvos = new Set(numerosLoja.filter(Boolean))
  if (alvos.size === 0) return out

  const dataInicio = new Date()
  dataInicio.setDate(dataInicio.getDate() - maxDias)
  const dataInicioStr = dataInicio.toISOString().slice(0, 10)

  type PedidoVenda = { id: number; numeroLoja?: string | number }
  const casados: { pedidoId: number; numeroLoja: string }[] = []
  try {
    for (let pagina = 1; pagina <= 15 && casados.length < alvos.size; pagina++) {
      const data = (await blingGet(companyKey, `/pedidos/vendas?pagina=${pagina}&limite=100&dataInicial=${dataInicioStr}`)) as { data?: PedidoVenda[] }
      const pedidos = data?.data ?? []
      if (pedidos.length === 0) break
      for (const p of pedidos) {
        const nl = String(p.numeroLoja ?? '')
        if (alvos.has(nl) && !casados.some((c) => c.numeroLoja === nl)) {
          casados.push({ pedidoId: p.id, numeroLoja: nl })
        }
      }
      if (pedidos.length < 100) break
    }
    for (const c of casados) {
      const det = (await blingGet(companyKey, `/pedidos/vendas/${c.pedidoId}`)) as { data?: { notaFiscal?: { id?: number } } }
      const nfId = det?.data?.notaFiscal?.id ?? 0
      if (!nfId) continue // ainda sem NF emitida — tenta de novo no próximo ciclo
      const nfe = (await blingGet(companyKey, `/nfe/${nfId}`)) as { data?: { numero?: number | string } }
      if (nfe?.data?.numero != null) out.set(c.numeroLoja, String(nfe.data.numero))
    }
  } catch { /* melhor devolver o que casou do que quebrar o ciclo inteiro */ }
  return out
}

// GET /api/bling/status - status de conexão de todas as empresas
router.get('/status', (_req: Request, res: Response) => {
  const status = Object.entries(COMPANIES).map(([key, company]) => ({
    key,
    name: company.name,
    cnpj: company.cnpj,
    connected: !!tokens[key],
    configured: !!company.clientId && !!company.clientSecret,
  }))
  res.json(status)
})

// GET /api/bling/auth/:company - inicia OAuth para a empresa (rota pública)
publicRouter.get('/auth/:company', (req: Request, res: Response) => {
  const company = COMPANIES[req.params.company]
  if (!company) return res.status(404).json({ error: 'Empresa não encontrada' })
  if (!company.clientId) return res.status(400).json({ error: 'Credenciais não configuradas para esta empresa' })

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: company.clientId,
    redirect_uri: BLING_REDIRECT_URI,
    state: req.params.company,
  })
  res.redirect(`${BLING_AUTH_URL}?${params.toString()}`)
})

// GET /api/bling/callback - recebe código e identifica empresa pelo state (rota pública)
publicRouter.get('/callback', async (req: Request, res: Response) => {
  const { code, state } = req.query
  const companyKey = state as string
  const company = COMPANIES[companyKey]

  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173'
  if (!code || !company) {
    return res.redirect(`${frontendUrl}?bling=error`)
  }

  try {
    const credentials = Buffer.from(`${company.clientId}:${company.clientSecret}`).toString('base64')

    const response = await axios.post(
      BLING_TOKEN_URL,
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: code as string,
        redirect_uri: BLING_REDIRECT_URI,
      }),
      {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${credentials}`,
        },
      }
    )

    tokens[companyKey] = {
      access_token: response.data.access_token,
      refresh_token: response.data.refresh_token,
    }
    await saveToken(companyKey)

    res.redirect(`${frontendUrl}?bling=connected&company=${companyKey}`)
  } catch (err) {
    console.error(`Erro ao autenticar ${companyKey}:`, err)
    res.redirect(`${frontendUrl}?bling=error`)
  }
})

// Refresh em andamento por empresa — o refresh token do Bling é rotativo (o antigo
// deixa de valer), então duas chamadas simultâneas com 401 NÃO podem renovar em paralelo.
const refreshEmAndamento = new Map<string, Promise<void>>()

// Renova token de uma empresa (serializado por empresa)
async function refreshToken(companyKey: string): Promise<void> {
  const emAndamento = refreshEmAndamento.get(companyKey)
  if (emAndamento) return emAndamento

  const promessa = (async () => {
    const company = COMPANIES[companyKey]
    const token = tokens[companyKey]
    if (!token?.refresh_token) throw new Error('Sem refresh token')

    const credentials = Buffer.from(`${company.clientId}:${company.clientSecret}`).toString('base64')

    const response = await axios.post(
      BLING_TOKEN_URL,
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: token.refresh_token,
      }),
      {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${credentials}`,
        },
      }
    )

    tokens[companyKey] = {
      access_token: response.data.access_token,
      refresh_token: response.data.refresh_token,
    }
    await saveToken(companyKey)
  })().finally(() => refreshEmAndamento.delete(companyKey))

  refreshEmAndamento.set(companyKey, promessa)
  return promessa
}

// Sem timeout uma chamada pendurada trava quem espera por ela (ex.: a importação do DIFAL
// ficaria "em andamento" para sempre).
const BLING_TIMEOUT_MS = 30_000

// Chamada autenticada ao Bling por empresa (com retry em 401 e 429).
// Exportada para outros módulos (ex.: separação) — NUNCA criar um segundo cliente/cache de token.
export async function blingGet(companyKey: string, path: string, retries = 5): Promise<unknown> {
  if (!tokens[companyKey]) {
    // Tenta recarregar do banco antes de desistir
    await loadTokensFromDB()
    if (!tokens[companyKey]) throw new Error(`Empresa ${companyKey} não conectada`)
  }

  try {
    const response = await axios.get(`${BLING_API}${path}`, {
      headers: { Authorization: `Bearer ${tokens[companyKey].access_token}` },
      timeout: BLING_TIMEOUT_MS,
    })
    return response.data
  } catch (err: unknown) {
    if (axios.isAxiosError(err)) {
      if (err.response?.status === 401) {
        await refreshToken(companyKey)
        const response = await axios.get(`${BLING_API}${path}`, {
          headers: { Authorization: `Bearer ${tokens[companyKey].access_token}` },
          timeout: BLING_TIMEOUT_MS,
        })
        return response.data
      }
      if (err.response?.status === 429 && retries > 0) {
        const wait = (6 - retries) * 5000 // 5s, 10s, 15s, 20s, 25s
        console.warn(`[Bling] Rate limit (429) em ${path}. Aguardando ${wait / 1000}s antes de tentar novamente...`)
        await new Promise((r) => setTimeout(r, wait))
        return blingGet(companyKey, path, retries - 1)
      }
    }
    throw err
  }
}

interface ResolveCarrierResult {
  /** null: a nota foi lida e veio SEM transportador (só no modo devolução — ver resolveCarrier) */
  carrierId: string | null
  linkDanfe: string | null
  nfKey: string | null
  // Preenchidos quando a NF é de venda por marketplace. Servem para o pedido já NASCER
  // sabendo que é do ML: a trava do notifier lê `mlOrderId`, e antes ela só era
  // preenchida horas depois, pela rotina de vínculo ME1 — nesse intervalo o aviso de
  // faturamento já tinha ido por WhatsApp ao comprador do ML, o que a cl. 3.b dos
  // Termos do ML proíbe (José, 12/11/2026: NF 13350).
  mlOrderId: string | null
  mlCompany: string | null
}

// CNPJ do intermediador que aparece nas NFs de venda do Mercado Livre (conferido nas
// notas da AVIC em 12/11/2026). Balcão e Loja Integrada vêm sem intermediador.
const CNPJ_INTERMEDIARIO_ML = '03007331000141'

/**
 * A NF é de venda por marketplace? Devolve o id do pedido no ML quando for dele.
 *
 * O `intermediador` é campo fiscal obrigatório da venda por marketplace, então separa os
 * canais sem depender de heurística: ML traz CNPJ preenchido e `numeroPedidoLoja` com
 * 14+ dígitos; balcão e site trazem os dois vazios ou curtos.
 */
export function marketplaceDaNf(companyKey: string, detail: BlingNFeDetailResponse, nfNumero: string):
    { mlOrderId: string | null; mlCompany: string | null } {
  const inter = (detail?.data?.intermediador?.cnpj ?? '').replace(/\D/g, '')
  const pedidoLoja = String(detail?.data?.numeroPedidoLoja ?? '').trim()
  if (!inter) return { mlOrderId: null, mlCompany: null }
  // SÓ o CNPJ do intermediador decide. Antes isto aceitava também "pedido com 14+
  // dígitos", e pedido da Shopee tem 16: a venda virava ML, o aviso ao comprador era
  // tentado lá, falhava, e a falha BLOQUEAVA o aviso por WhatsApp — o cliente da Shopee
  // não recebia nada. Achado na revisão do PR #1 (22/11/2026).
  const ehML = inter === CNPJ_INTERMEDIARIO_ML
  if (!ehML) {
    // outro marketplace: não sabemos o id, mas também não se avisa por fora da
    // plataforma — devolve o pedido da loja para o notifier ter o que travar
    console.log(`[Bling] NF ${nfNumero}: venda de marketplace (intermediário ${inter}) — sem aviso externo`)
    return { mlOrderId: pedidoLoja || `MKT-${nfNumero}`, mlCompany: null }
  }
  // A chave do Bling NÃO é a do Mercado Livre: aqui as empresas são `avic`, `agrogranja`
  // e `equipage`; lá são `avic`, `agro` e `equi`. Gravar a do Bling fazia o notifier
  // tentar responder como "agrogranja", conta que não existe no ML — o erro era tratado
  // como conversa fechada e o comprador de Agrogranja e Equipage NÃO recebia aviso
  // nenhum. Passava despercebido porque em AVIC as duas chaves coincidem.
  // O `code` de COMPANIES já é exatamente a chave do ML (AVIC/AGRO/EQUI).
  const chaveMl = COMPANIES[companyKey]?.code?.toLowerCase() ?? null
  if (!chaveMl) {
    console.log(`[Bling] NF ${nfNumero}: empresa "${companyKey}" sem equivalente no ML`)
    return { mlOrderId: pedidoLoja || null, mlCompany: null }
  }
  return { mlOrderId: pedidoLoja || null, mlCompany: chaveMl }
}

// Busca e vincula transportadora de uma NF pelo ID interno do Bling
// `aceitarSemRastreio`: devolução entra no painel mesmo com transportadora sem API (aparece "sem rastreio automático")
async function resolveCarrier(companyKey: string, nfId: number, nfNumero: string, aceitarSemRastreio = false): Promise<ResolveCarrierResult | undefined> {
  try {
    const detail = (await blingGet(companyKey, `/nfe/${nfId}`)) as BlingNFeDetailResponse
    const transportador = detail?.data?.transporte?.transportador
    const linkDanfe = detail?.data?.linkDanfe ?? null
    const nfKey = detail?.data?.chaveAcesso ?? null
    const { mlOrderId, mlCompany } = marketplaceDaNf(companyKey, detail, nfNumero)
    if (!transportador?.numeroDocumento) {
      // devolução: a nota foi lida e não tem transportador — quem decide se ela entra é importarDevolucoes
      return aceitarSemRastreio ? { carrierId: null, linkDanfe, nfKey, mlOrderId, mlCompany } : undefined
    }
    // devolução pelo Mercado Envios volta sozinha pelo ML (sem coleta): o nome pode vir como "Mercado Envios" ou
    // com a razão social do ML (EBAZAR.COM.BR LTDA, CNPJ do intermediador das vendas do ML)
    if (aceitarSemRastreio && (/mercado|ebazar/i.test(transportador.nome ?? '')
        || transportador.numeroDocumento.replace(/\D/g, '') === CNPJ_INTERMEDIARIO_ML)) {
      return undefined
    }

    const cnpjRaw = transportador.numeroDocumento
    const cnpjNormalizado = cnpjRaw.replace(/\D/g, '')

    // Busca por CNPJ normalizado (só dígitos) ou pelo valor exato do Bling
    const existing = await prisma.carrier.findFirst({
      where: { OR: [{ cnpj: cnpjNormalizado }, { cnpj: cnpjRaw }] },
    })
    if (existing) {
      // Garante que transportadoras bloqueadas recriadas manualmente não sejam vinculadas
      const bloqueadaExistente = CARRIERS_BLOCKED.some(t => new RegExp(`\\b${t}\\b`).test(existing.name.toUpperCase()))
      if (bloqueadaExistente) {
        console.log(`[Bling] NF ${nfNumero}: transportadora bloqueada ("${existing.name}") — ignorada`)
        return undefined
      }
      // Só importa se a transportadora tem API de rastreamento configurada
      if (existing.trackingSystem === TrackingSystem.NONE && !aceitarSemRastreio) {
        console.log(`[Bling] NF ${nfNumero}: transportadora "${existing.name}" sem API de rastreamento — ignorada`)
        return undefined
      }
      console.log(`[Bling] NF ${nfNumero}: transportadora "${transportador.nome}" vinculada a "${existing.name}"`)
      return { carrierId: existing.id, linkDanfe, nfKey, mlOrderId, mlCompany }
    }
    if (transportador.nome) {
      // Ignora envios do Mercado Livre — não há rastreio disponível
      if (/mercado/i.test(transportador.nome)) {
        console.log(`[Bling] NF ${nfNumero}: Mercado Envios — ignorada`)
        return undefined
      }

      // Ignora transportadoras bloqueadas
      const bloqueada = CARRIERS_BLOCKED.some(t => new RegExp(`\\b${t}\\b`).test((transportador.nome ?? '').toUpperCase()))
      if (bloqueada) {
        console.log(`[Bling] NF ${nfNumero}: transportadora bloqueada ("${transportador.nome}") — ignorada`)
        return undefined
      }

      // Antes de criar, verifica se já existe transportadora com o mesmo nome (filiais com CNPJs diferentes)
      const existingByName = await prisma.carrier.findFirst({
        where: { name: transportador.nome },
      })
      if (existingByName) {
        if (existingByName.trackingSystem === TrackingSystem.NONE && !aceitarSemRastreio) {
          console.log(`[Bling] NF ${nfNumero}: transportadora "${existingByName.name}" sem API de rastreamento — ignorada`)
          return undefined
        }
        console.log(`[Bling] NF ${nfNumero}: transportadora "${transportador.nome}" vinculada pelo nome (CNPJ diferente: ${cnpjNormalizado})`)
        return { carrierId: existingByName.id, linkDanfe, nfKey, mlOrderId, mlCompany }
      }

      try {
        // Cria o registro para visibilidade no painel, mas não importa a NF ainda
        // (aguarda configuração do trackingSystem pelo admin)
        const criada = await prisma.carrier.create({
          data: { name: transportador.nome, cnpj: cnpjNormalizado, phone: '' },
        })
        if (aceitarSemRastreio) return { carrierId: criada.id, linkDanfe, nfKey, mlOrderId, mlCompany }
        console.log(`[Bling] NF ${nfNumero}: transportadora "${transportador.nome}" criada (sem API configurada — NF ignorada)`)
        return undefined
      } catch (createErr: unknown) {
        // Se outra requisição concorrente já criou, verifica se tem API antes de retornar
        if (createErr instanceof Error && 'code' in createErr && (createErr as { code: string }).code === 'P2002') {
          const found = await prisma.carrier.findFirst({
            where: { OR: [{ cnpj: cnpjNormalizado }, { cnpj: cnpjRaw }] },
          })
          if (found && (aceitarSemRastreio || found.trackingSystem !== TrackingSystem.NONE)) return { carrierId: found.id, linkDanfe, nfKey, mlOrderId, mlCompany }
          return undefined
        }
        throw createErr
      }
    }
  } catch (err) {
    console.warn(`[Bling] Não foi possível buscar detalhes da NF ${nfNumero}:`, err)
  }
  return undefined
}

/** a NF como a lista (/nfe) e o detalhe (/nfe/{id}) do Bling a entregam: só o que vira pedido */
interface NfParaPedido {
  numero?: number | string
  valor?: number
  dataEmissao?: string
  contato?: { nome?: string; email?: string; telefone?: string; numeroDocumento?: string }
  destinatario?: { numeroDocumento?: string }
}

/**
 * Cria o pedido do Order Tracker a partir de uma NF do Bling — a mesma regra para a importação normal e para a
 * importação pela Frenet. Avisa FATURADO só se a NF foi emitida há até 48h (não dispara aviso retroativo).
 */
/** tipo do envio do pedido novo; a devolução traz o próprio número do pedido (numeroDevolucao) */
interface TipoDoPedido { tipoEnvio: TipoEnvio; naturezaOperacao: string | null; cnpjRastreio?: string | null; numeroPedido?: string }

/**
 * Número do pedido de devolução: AVIC-DEV-<id da nota no Bling>. Não usa o número da NF porque a nota do cliente
 * (CNPJ) segue a numeração DELE — dois clientes podem mandar a nota nº 45, e ela pode repetir o número de uma venda nossa.
 */
function numeroDevolucao(companyCode: string, blingId: number): string {
  return `${companyCode}-DEV-${blingId}`
}

async function criarPedidoDaNf(
  company: { name: string; code: string; cnpj: string }, nf: NfParaPedido, resolved: ResolveCarrierResult, nota: string,
  tipo: TipoDoPedido = { tipoEnvio: 'VENDA', naturezaOperacao: null },
) {
  const devolucao = tipo.tipoEnvio === 'DEVOLUCAO'
  const newOrder = await prisma.order.create({
    data: {
      orderNumber: tipo.numeroPedido ?? `${company.code}-NF-${nf.numero}`,
      customerName: nf.contato?.nome ?? 'Cliente não informado',
      customerEmail: nf.contato?.email ?? null,
      customerPhone: nf.contato?.telefone?.replace(/\D/g, '') || null,
      nfNumber: String(nf.numero),
      nfValue: nf.valor ?? null,
      nfIssuedAt: nf.dataEmissao ? new Date(nf.dataEmissao) : null,
      senderCnpj: company.cnpj,
      recipientCnpj: (nf.contato?.numeroDocumento ?? nf.destinatario?.numeroDocumento)?.replace(/\D/g, '') ?? null,
      carrierId: resolved.carrierId,
      linkDanfe: resolved.linkDanfe,
      nfKey: resolved.nfKey,
      // o pedido já nasce sabendo que é de marketplace: é o que a trava do
      // notifier lê para NÃO avisar o comprador fora da plataforma. Antes isso
      // só chegava horas depois, pelo vínculo ME1, e o aviso de faturamento já
      // tinha ido por WhatsApp (cl. 3.b dos Termos do ML)
      // devolução não é venda no ML: sem vínculo, nenhuma rotina do ML (envio, nota, mensagem) mexe nela
      mlOrderId: devolucao ? null : resolved.mlOrderId,
      mlCompany: devolucao ? null : resolved.mlCompany,
      tipoEnvio: tipo.tipoEnvio,
      naturezaOperacao: tipo.naturezaOperacao,
      cnpjRastreio: tipo.cnpjRastreio ?? null,
      statusHistory: { create: { status: 'PENDING', note: nota } },
    },
  })

  // Notifica cliente FATURADO apenas se a NF foi emitida recentemente (≤48h).
  // Evita disparar FATURADO retroativo ao importar NFs antigas (ex: transportadora
  // liberada depois, ou reimportação).
  const emissao = newOrder.nfIssuedAt ? newOrder.nfIssuedAt.getTime() : 0
  const recente = emissao > 0 && (Date.now() - emissao) <= 48 * 60 * 60 * 1000
  // devolução: o cliente não recebe aviso nenhum (decisão do José, 29/11/2026)
  if (recente && !devolucao) {
    notifyFaturado({
      id: newOrder.id,
      orderNumber: newOrder.orderNumber,
      nfNumber: newOrder.nfNumber,
      customerName: newOrder.customerName,
      customerEmail: newOrder.customerEmail,
      customerPhone: newOrder.customerPhone,
      senderCnpj: newOrder.senderCnpj,
      linkDanfe: resolved.linkDanfe,
      nfIssuedAt: newOrder.nfIssuedAt,
    }).catch(err => console.error(`[Notifier] Erro ao notificar FATURADO ${newOrder.orderNumber}:`, err))
  }
  // nota de conserto/bonificação/devolução: liga à pendência aberta do cliente (se houver)
  if (newOrder.tipoEnvio !== 'VENDA') {
    await ligarNotaAPendencia(newOrder).catch((err) => console.error(`[Pendencias] Erro ao ligar ${newOrder.orderNumber}:`, err))
  }
  return newOrder
}

/**
 * Traz para o Order Tracker uma NF do Bling enviada pela Frenet cujo transportador na nota está errado, vazio ou
 * sem rastreio (por isso a importação normal a ignorou). A transportadora do pedido é a escolhida pela Frenet.
 * Devolve o id do pedido (o que já existia, se outra rotina importou antes).
 */
export async function importarNfPelaFrenet(companyKey: string, nfId: number, carrierId: string): Promise<{ id: string; orderNumber: string; nfIssuedAt: Date | null } | null> {
  const company = COMPANIES[companyKey]
  if (!company) return null
  const det = (await blingGet(companyKey, `/nfe/${nfId}`)) as { data?: NfParaPedido & { valorNota?: number; linkDanfe?: string; chaveAcesso?: string; situacao?: number; tipo?: number; intermediador?: { cnpj?: string }; numeroPedidoLoja?: string | number } }
  const nf = det?.data
  if (!nf?.numero) return null
  // só NF de saída emitida (situação 5, 6 ou 7, tipo 1 — mesma regra do DIFAL, difal/importar.ts): cancelada,
  // rejeitada ou denegada não vira pedido (nem aviso de FATURADO ao cliente)
  if (nf.tipo !== undefined && nf.tipo !== 1) return null
  if (nf.situacao !== undefined && ![5, 6, 7].includes(nf.situacao)) return null
  const existente = await prisma.order.findUnique({ where: { orderNumber: `${company.code}-NF-${nf.numero}` }, select: { id: true, orderNumber: true, nfIssuedAt: true } })
  if (existente) return existente
  const { mlOrderId, mlCompany } = marketplaceDaNf(companyKey, det as BlingNFeDetailResponse, String(nf.numero))
  try {
    const criado = await criarPedidoDaNf(company, { ...nf, valor: nf.valorNota },
      { carrierId, linkDanfe: nf.linkDanfe ?? null, nfKey: nf.chaveAcesso ?? null, mlOrderId, mlCompany },
      `Importado pela Frenet: envio com etiqueta, transportador da nota fora do rastreio (${company.name})`)
    return { id: criado.id, orderNumber: criado.orderNumber, nfIssuedAt: criado.nfIssuedAt }
  } catch (err) {
    // a importação normal criou o mesmo pedido agora há pouco (orderNumber único): usa o que existe
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return prisma.order.findUnique({ where: { orderNumber: `${company.code}-NF-${nf.numero}` }, select: { id: true, orderNumber: true, nfIssuedAt: true } })
    }
    throw err
  }
}

// POST /api/bling/sync - importa NFs de todas as empresas conectadas
export async function runBlingSync(limite?: number, onlyCompany?: string, onProgress?: BlingProgressCallback) {
  if (syncRunning) {
    console.log('[Bling] Sync já em andamento — chamada duplicada ignorada.')
    return { totalCriados: 0, totalIgnorados: 0, results: {} }
  }
  syncRunning = true

  try {
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key] && (!onlyCompany || key === onlyCompany))

  if (connectedCompanies.length === 0) {
    console.log('[Bling] Nenhuma empresa conectada — sync ignorado.')
    return { totalCriados: 0, totalIgnorados: 0, results: {} }
  }

  // reclamações do ML sem o CPF/CNPJ do cliente: completa antes, para as notas de devolução desta rodada se ligarem
  // String(err): o erro do axios traz o token do Bling no cabeçalho — não vai para o log
  await completarDocumentoDasPendencias(documentoDoClienteNaNf).catch((err) => console.error('[Pendencias] Erro ao completar documentos:', String(err)))

  const results: Record<string, { criados: number; ignorados: number }> = {}
  let runningCriados = 0
  let runningIgnorados = 0

  for (const companyKey of connectedCompanies) {
    const company = COMPANIES[companyKey]
    let criados = 0
    let ignorados = 0

    try {
      // Importa NFs dos últimos 90 dias com paginação
      const dataInicio = new Date()
      dataInicio.setDate(dataInicio.getDate() - 90)
      const dataInicioStr = dataInicio.toISOString().slice(0, 10)

      // Carrega nfNumbers já existentes para esta empresa em memória (evita N consultas ao banco)
      const existingOrders = await prisma.order.findMany({
        // devoluções têm numeração própria (podem repetir o número de uma venda): ficam fora desta lista
        where: { senderCnpj: company.cnpj, tipoEnvio: { not: 'DEVOLUCAO' } },
        select: { id: true, nfNumber: true, customerPhone: true, recipientCnpj: true, tipoEnvio: true, naturezaOperacao: true },
      })
      const naturezas = await nomesDasNaturezas(companyKey)
      const existingMap = new Map(existingOrders.map(o => [o.nfNumber, o]))

      let pagina = 1
      let totalNFs = 0
      while (true) {
        const nfeData = (await blingGet(companyKey, `/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${dataInicioStr}`)) as BlingListResponse
        const nfes: BlingNFe[] = nfeData?.data ?? []
        console.log(`[Bling] ${company.name} — página ${pagina}: ${nfes.length} NFs`)
        if (nfes.length === 0) break
        totalNFs += nfes.length

        for (const nf of nfes) {
          if (limite && criados >= limite) break

          const naturezaOperacao = naturezas.get(nf.naturezaOperacao?.id ?? 0) ?? null
          const tipoEnvio = classificarNota(1, naturezaOperacao)

          // Deduplicação por nfNumber em memória (sem consulta ao banco)
          const existing = existingMap.get(String(nf.numero))

          if (existing) {
            // Preenche campos que ainda não estão salvos
            const phone = nf.contato?.telefone?.replace(/\D/g, '') || null
            const recipientCnpj = (nf.contato?.numeroDocumento ?? nf.destinatario?.numeroDocumento)?.replace(/\D/g, '') || null
            const updates: Record<string, unknown> = {}
            if (phone && !existing.customerPhone) updates.customerPhone = phone
            if (recipientCnpj && !existing.recipientCnpj) updates.recipientCnpj = recipientCnpj
            // bonificação/outras saídas importadas antes da separação passam para "Envios ao cliente"
            if (tipoEnvio && naturezaOperacao && (existing.tipoEnvio !== tipoEnvio || existing.naturezaOperacao !== naturezaOperacao)) {
              updates.tipoEnvio = tipoEnvio
              updates.naturezaOperacao = naturezaOperacao
            }
            if (Object.keys(updates).length > 0) {
              await prisma.order.update({ where: { id: existing.id }, data: updates })
            }
            ignorados++
            runningIgnorados++
            onProgress?.({ company: company.name, criados: runningCriados, ignorados: runningIgnorados, currentNf: String(nf.numero) })
            continue
          }

          // remessa para conserto que vai ao fabricante: fora do painel (não é envio ao cliente).
          // Sem os nomes das naturezas (Bling recusou) não dá para saber o tipo: a nota espera a próxima rodada,
          // em vez de entrar como venda e avisar quem não é cliente (ex.: fabricante)
          if (!tipoEnvio || naturezas.size === 0) {
            ignorados++
            runningIgnorados++
            continue
          }

          await new Promise((r) => setTimeout(r, 200)) // delay reduzido — retry automático em caso de 429
          const resolved = await resolveCarrier(companyKey, nf.id, String(nf.numero))

          // Sem transportadora rastreável → ignora (ex: Mercado Envios, sem transporte)
          if (!resolved) {
            ignorados++
            runningIgnorados++
            onProgress?.({ company: company.name, criados: runningCriados, ignorados: runningIgnorados, currentNf: String(nf.numero) })
            continue
          }

          await criarPedidoDaNf(company, nf, resolved, `Importado do Bling (${company.name})`, { tipoEnvio, naturezaOperacao })

          criados++
          runningCriados++
          onProgress?.({ company: company.name, criados: runningCriados, ignorados: runningIgnorados, currentNf: String(nf.numero) })
        }

        if (limite && criados >= limite) break
        pagina++
      }
      console.log(`[Bling] ${company.name}: total ${totalNFs} NFs processadas`)

      const devolucoes = await importarDevolucoes(companyKey, naturezas)
      criados += devolucoes
      runningCriados += devolucoes
    } catch (err) {
      console.error(`Erro ao sincronizar ${companyKey}:`, err)
    }

    results[companyKey] = { criados, ignorados }
  }

  const totalCriados = Object.values(results).reduce((s, r) => s + r.criados, 0)
  const totalIgnorados = Object.values(results).reduce((s, r) => s + r.ignorados, 0)

  return { totalCriados, totalIgnorados, results }
  } finally {
    syncRunning = false
  }
}

router.post('/sync', async (req: Request, res: Response) => {
  await loadTokensFromDB()
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connectedCompanies.length === 0) {
    return res.status(401).json({ error: 'Nenhuma empresa conectada ao Bling.' })
  }

  const limite = req.body?.limite ? Number(req.body.limite) : undefined
  const onlyCompany = req.body?.company as string | undefined
  const result = await runBlingSync(limite, onlyCompany)
  res.json({ message: 'Sincronização concluída', ...result })
})

// GET /api/bling/sync-stream — SSE com progresso em tempo real
router.get('/sync-stream', async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders()

  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)

  if (syncRunning) {
    send('error', { message: 'Sincronização já em andamento. Aguarde e tente novamente.' })
    res.end()
    return
  }

  await loadTokensFromDB()
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connectedCompanies.length === 0) {
    send('error', { message: 'Nenhuma empresa conectada ao Bling.' })
    res.end()
    return
  }

  const onlyCompany = (req.query.company as string) || undefined

  // Heartbeat a cada 30s para evitar que o proxy do Railway corte a conexão
  // durante esperas longas (ex: retry de rate limit do Bling pode levar até 75s)
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 30000)

  try {
    const result = await runBlingSync(undefined, onlyCompany, (progress) => send('progress', progress))
    send('done', result)
  } catch (err) {
    send('error', { message: String(err) })
  } finally {
    clearInterval(heartbeat)
    res.end()
  }
})

// GET /api/bling/debug/nfe/:id?company=agrogranja - detalhes de uma NF específica
router.get('/debug/nfe/:id', async (req: Request, res: Response) => {
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connectedCompanies.length === 0) return res.status(401).json({ error: 'Não conectado' })
  const requested = req.query.company as string | undefined
  const companyKey = requested && connectedCompanies.includes(requested) ? requested : connectedCompanies[0]
  try {
    const data = await blingGet(companyKey, `/nfe/${req.params.id}`)
    res.json(data)
  } catch (err) {
    res.status(500).json({ error: String(err), companyKey })
  }
})

// GET /api/bling/debug/pedido/:id - detalhes de um pedido de venda específico
router.get('/debug/pedido/:id', async (req: Request, res: Response) => {
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connectedCompanies.length === 0) return res.status(401).json({ error: 'Não conectado' })
  try {
    const data = await blingGet(connectedCompanies[0], `/pedidos/vendas/${req.params.id}`)
    res.json(data)
  } catch (err) {
    res.status(500).json({ error: String(err) })
  }
})

// GET /api/bling/debug/lojas - lista as lojas/canais de venda do Bling
router.get('/debug/lojas', async (_req: Request, res: Response) => {
  const connected = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connected.length === 0) return res.status(401).json({ error: 'Não conectado' })
  const result: Record<string, unknown> = {}
  for (const companyKey of connected) {
    try {
      result[companyKey] = await blingGet(companyKey, '/lojas')
    } catch (err) {
      result[companyKey] = { error: String(err) }
    }
  }
  res.json(result)
})

// GET /api/bling/debug/find/:numero - acha NF por número paginando e retorna id+linkDanfe
router.get('/debug/find/:numero', async (req: Request, res: Response) => {
  const connected = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connected.length === 0) return res.status(401).json({ error: 'Não conectado' })
  const alvo = String(parseInt(req.params.numero, 10))
  const dataInicio = new Date(); dataInicio.setDate(dataInicio.getDate() - 365)
  const dataInicioStr = dataInicio.toISOString().slice(0, 10)
  for (const companyKey of connected) {
    let pagina = 1
    while (true) {
      const data = (await blingGet(companyKey, `/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${dataInicioStr}`)) as BlingListResponse
      const nfes = data?.data ?? []
      if (nfes.length === 0) break
      const found = nfes.find(n => String(parseInt(String(n.numero), 10)) === alvo)
      if (found?.id) {
        const detail = (await blingGet(companyKey, `/nfe/${found.id}`)) as BlingNFeDetailResponse
        return res.json({ companyKey, id: found.id, numero: found.numero, linkDanfe: detail?.data?.linkDanfe ?? null, paginaEncontrada: pagina })
      }
      if (nfes.length < 100) break
      pagina++
    }
  }
  res.json({ error: 'NF não encontrada na paginação', alvo })
})

// GET /api/bling/debug/naturezas?desde=AAAA-MM-DD — LEITURA: quantas notas de entrada e de saída existem por natureza
// da operação, por empresa. Serve para o José dizer quais naturezas são conserto/devolução, bonificação ou compra
// antes de criar os cards de Devoluções e Envios ao cliente. Não grava nada e não devolve nome/CPF de cliente.
const DIAS_MAX_NATUREZAS = 400 // limita o histórico percorrido (cada página é uma chamada ao Bling)
const PAUSA_PAGINA_NATUREZAS_MS = 300

router.get('/debug/naturezas', async (req: Request, res: Response) => {
  const desde = String(req.query.desde ?? '')
  const dias = (Date.now() - Date.parse(desde)) / 86400000
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || isNaN(dias) || dias < 0 || dias > DIAS_MAX_NATUREZAS) {
    return res.status(400).json({ error: `Informe ?desde=AAAA-MM-DD, uma data válida de até ${DIAS_MAX_NATUREZAS} dias atrás` })
  }
  const conectadas = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  const resultado: Record<string, unknown> = {}
  for (const companyKey of conectadas) {
    try {
      resultado[companyKey] = await contarNaturezas(companyKey, desde)
    } catch (err) {
      resultado[companyKey] = { error: String(err) }
    }
  }
  res.json(resultado)
})

type ContagemNatureza = { natureza: string; notas: number; emitidasPorNos: number; deTerceiros: number; semChave: number; exemplos: string[] }

/**
 * Nome de cada natureza da operação da empresa, pelo id. Se o Bling recusar, devolve vazio e avisa no log: as notas de
 * saída seguem como venda (como antes) e as de entrada não entram até a próxima rodada.
 */
async function nomesDasNaturezas(companyKey: string): Promise<Map<number, string>> {
  // a lista quase nunca muda: guarda por algumas horas em vez de pedir ao Bling a cada rodada
  const guardada = naturezasGuardadas.get(companyKey)
  if (guardada && Date.now() - guardada.em < NATUREZAS_VALIDADE_MS) return guardada.nomes
  const nomes = new Map<number, string>()
  try {
    for (let pagina = 1; ; pagina++) {
      const r = (await blingGet(companyKey, `/naturezas-operacoes?pagina=${pagina}&limite=100`)) as { data?: { id: number; descricao: string }[] }
      for (const n of r.data ?? []) nomes.set(n.id, n.descricao)
      if ((r.data ?? []).length < 100) break
    }
  } catch (err) {
    console.error(`[Bling] ${companyKey}: nomes das naturezas indisponíveis —`, String(err))
  }
  if (nomes.size > 0) naturezasGuardadas.set(companyKey, { em: Date.now(), nomes })
  return nomes
}
const NATUREZAS_VALIDADE_MS = 6 * 3600_000
const naturezasGuardadas = new Map<string, { em: number; nomes: Map<number, string> }>()

/**
 * Devolução que não virou pedido (sem transportadora, Mercado Envios, bloqueada) só é olhada de novo depois de 24h:
 * sem isso, cada rodada da sincronização pedia o detalhe dela ao Bling outra vez.
 */
const DEVOLUCAO_REAVALIAR_MS = 24 * 3600_000
const devolucaoAvaliadaEm = new Map<number, number>()

/** devoluções desde esta data (pedido do José: as que ainda não voltaram desde o começo do ano) */
const DEVOLUCOES_DESDE = '2026-01-01'
const DEVOLUCOES_MAX_DIAS = 365
/** situação da nota no Bling: 5 autorizada, 6 emitida DANFE, 7 registrada */
const SITUACOES_EMITIDA = [5, 6, 7]

/**
 * Notas de ENTRADA de devolução (remessa para conserto e devolução de venda com transportadora) viram pedidos do tipo
 * DEVOLUCAO. A nota pode ser nossa (cliente CPF) ou do cliente (CNPJ) — nesse caso a transportadora é consultada pelo
 * CNPJ do cliente. Devolução de venda pelo Mercado Envios não entra: resolveCarrier ignora o Mercado Livre.
 * Devolve quantas criou.
 */
async function importarDevolucoes(companyKey: string, naturezas: Map<number, string>): Promise<number> {
  const company = COMPANIES[companyKey]
  const cnpjProprio = company.cnpj.replace(/\D/g, '')
  const limite = new Date(Date.now() - DEVOLUCOES_MAX_DIAS * 86400000).toISOString().slice(0, 10)
  const desde = limite > DEVOLUCOES_DESDE ? limite : DEVOLUCOES_DESDE
  const existentes = new Set((await prisma.order.findMany({
    where: { tipoEnvio: 'DEVOLUCAO', orderNumber: { startsWith: `${company.code}-DEV-` } },
    select: { orderNumber: true },
  })).map((o) => o.orderNumber))

  let criados = 0
  for (let pagina = 1; ; pagina++) {
    const data = (await blingGet(companyKey, `/nfe?tipo=0&pagina=${pagina}&limite=100&dataEmissaoInicial=${desde}`)) as BlingListResponse
    const nfes = data?.data ?? []
    for (const nf of nfes) {
      const naturezaOperacao = naturezas.get(nf.naturezaOperacao?.id ?? 0) ?? null
      if (classificarNota(0, naturezaOperacao) !== 'DEVOLUCAO') continue
      const numeroPedido = numeroDevolucao(company.code, nf.id)
      if (existentes.has(numeroPedido)) continue
      if (nf.situacao !== undefined && !SITUACOES_EMITIDA.includes(nf.situacao)) continue

      const avaliadaEm = devolucaoAvaliadaEm.get(nf.id)
      if (avaliadaEm && Date.now() - avaliadaEm < DEVOLUCAO_REAVALIAR_MS) continue

      await new Promise((r) => setTimeout(r, 200))
      const resolved = await resolveCarrier(companyKey, nf.id, String(nf.numero), true)
      // nota lida sem transportador: remessa para conserto entra com transportadora "A definir" (é sempre produto
      // voltando — ex.: etiqueta reversa dos Correios, NF 13238, José 29/11/2026); devolução de venda sem
      // transportadora fica fora (é a automática do Mercado Livre, sem coleta).
      // undefined = Mercado Envios, bloqueada ou erro ao ler a nota: não entra (erro tenta de novo depois)
      const semTransportadoraForaDoPainel = resolved?.carrierId === null && !/CONSERTO/i.test(naturezaOperacao ?? '')
      if (!resolved || semTransportadoraForaDoPainel) {
        devolucaoAvaliadaEm.set(nf.id, Date.now())
        continue
      }

      // CNPJ do emitente = posições 7 a 20 da chave de acesso
      const emitente = nf.chaveAcesso?.slice(6, 20) ?? ''
      const cnpjRastreio = emitente && emitente !== cnpjProprio ? emitente : null
      try {
        await criarPedidoDaNf(company, nf, resolved, `Devolução importada do Bling (${naturezaOperacao})`,
          { tipoEnvio: 'DEVOLUCAO', naturezaOperacao, cnpjRastreio, numeroPedido })
        existentes.add(numeroPedido)
        criados++
      } catch (err) {
        // outra rodada criou a mesma devolução agora há pouco (número único)
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') continue
        throw err
      }
    }
    if (nfes.length < 100) break
  }
  if (criados > 0) console.log(`[Bling] ${company.name}: ${criados} devolução(ões) nova(s)`)
  return criados
}

async function contarNaturezas(companyKey: string, desde: string) {
  const nomes = await nomesDasNaturezas(companyKey)
  const erroNomes = nomes.size === 0 ? 'nomes das naturezas indisponíveis (veja o log)' : null
  // CNPJ do emitente fica nas posições 7 a 20 da chave de acesso: diz se a nota é nossa ou do cliente/fornecedor
  const cnpjProprio = COMPANIES[companyKey].cnpj.replace(/\D/g, '')
  const porTipo: Record<string, ContagemNatureza[]> = {}
  for (const [tipo, rotulo] of [['0', 'entrada'], ['1', 'saida']] as const) {
    const grupos = new Map<number, ContagemNatureza>()
    for (let pagina = 1; ; pagina++) {
      const r = (await blingGet(companyKey, `/nfe?tipo=${tipo}&pagina=${pagina}&limite=100&dataEmissaoInicial=${desde}`)) as {
        data?: { numero: string; chaveAcesso?: string; naturezaOperacao?: { id?: number } }[]
      }
      for (const nf of r.data ?? []) {
        const id = nf.naturezaOperacao?.id ?? 0
        const g = grupos.get(id) ?? { natureza: nomes.get(id) ?? `natureza ${id}`, notas: 0, emitidasPorNos: 0, deTerceiros: 0, semChave: 0, exemplos: [] }
        g.notas++
        // sem chave (em digitação, rejeitada): não dá para saber o emitente
        if (!nf.chaveAcesso) g.semChave++
        else if (nf.chaveAcesso.slice(6, 20) === cnpjProprio) g.emitidasPorNos++
        else g.deTerceiros++
        if (g.exemplos.length < 5) g.exemplos.push(nf.numero)
        grupos.set(id, g)
      }
      if ((r.data ?? []).length < 100) break
      await new Promise((ok) => setTimeout(ok, PAUSA_PAGINA_NATUREZAS_MS))
    }
    porTipo[rotulo] = [...grupos.values()].sort((a, b) => b.notas - a.notas)
  }
  return erroNomes ? { ...porTipo, aviso: erroNomes } : porTipo
}

// GET /api/bling/debug - testa a API do Bling e retorna resposta bruta
router.get('/debug', async (_req: Request, res: Response) => {
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connectedCompanies.length === 0) {
    return res.status(401).json({ error: 'Nenhuma empresa conectada' })
  }

  const companyKey = connectedCompanies[0]
  const results: Record<string, unknown> = {}

  try {
    results['nfe'] = await blingGet(companyKey, '/nfe?pagina=1&limite=10')
  } catch (err) {
    results['nfe_error'] = axios.isAxiosError(err)
      ? { status: err.response?.status, data: err.response?.data }
      : String(err)
  }

  try {
    results['pedidos'] = await blingGet(companyKey, '/pedidos/vendas?pagina=1&limite=10')
  } catch (err) {
    results['pedidos_error'] = axios.isAxiosError(err)
      ? { status: err.response?.status, data: err.response?.data }
      : String(err)
  }

  res.json(results)
})

// POST /api/bling/enrich - preenche transportadora nos pedidos existentes sem carrier
router.post('/enrich', async (_req: Request, res: Response) => {
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connectedCompanies.length === 0) {
    return res.status(401).json({ error: 'Nenhuma empresa conectada ao Bling.' })
  }

  // Pedidos sem transportadora que têm número de NF
  const ordersWithoutCarrier = await prisma.order.findMany({
    where: { carrierId: null, nfNumber: { not: null }, tipoEnvio: { not: 'DEVOLUCAO' as const }, },
    select: { id: true, nfNumber: true, senderCnpj: true },
  })

  if (ordersWithoutCarrier.length === 0) {
    return res.json({ message: 'Nenhum pedido sem transportadora encontrado.', atualizados: 0 })
  }

  console.log(`[Enrich] ${ordersWithoutCarrier.length} pedidos sem transportadora`)

  // Monta mapa de nfNumber → blingId paginando todas as NFs do Bling
  const nfMap: Record<string, { blingId: number; companyKey: string }> = {}
  const nfNumbersNeeded = new Set(ordersWithoutCarrier.map((o) => String(o.nfNumber).replace(/^0+/, '')))

  const enrichDataInicio = new Date()
  enrichDataInicio.setDate(enrichDataInicio.getDate() - 90)
  const enrichDataInicioStr = enrichDataInicio.toISOString().slice(0, 10)

  for (const companyKey of connectedCompanies) {
    let pagina = 1
    while (true) {
      const data = (await blingGet(companyKey, `/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${enrichDataInicioStr}`)) as BlingListResponse
      const nfes: BlingNFe[] = data?.data ?? []
      if (nfes.length === 0) break

      for (const nf of nfes) {
        const numSemZero = String(nf.numero).replace(/^0+/, '')
        if (nfNumbersNeeded.has(numSemZero)) {
          nfMap[numSemZero] = { blingId: nf.id, companyKey }
        }
      }

      if (nfes.length < 100) break
      pagina++
    }
    console.log(`[Enrich] ${companyKey}: mapeadas ${Object.keys(nfMap).length} NFs`)
  }

  let atualizados = 0
  let semDados = 0

  for (const order of ordersWithoutCarrier) {
    const numSemZero = String(order.nfNumber).replace(/^0+/, '')
    const entry = nfMap[numSemZero]
    if (!entry) { semDados++; continue }

    const resolved = await resolveCarrier(entry.companyKey, entry.blingId, String(order.nfNumber))
    if (!resolved) { semDados++; continue }

    await prisma.order.update({ where: { id: order.id }, data: { carrierId: resolved.carrierId, linkDanfe: resolved.linkDanfe, nfKey: resolved.nfKey } })
    atualizados++

    // Pausa para respeitar o rate limit do Bling
    await new Promise((r) => setTimeout(r, 600))
  }

  console.log(`[Enrich] Concluído: ${atualizados} atualizados, ${semDados} sem dados de transportadora`)
  res.json({ message: 'Enriquecimento concluído', atualizados, semDados })
})

// POST /api/bling/backfill-nf-values - preenche nfValue e nfIssuedAt nos pedidos existentes
// O valorNota não está na listagem — busca via /nfe/:id para cada pedido
// nfIssuedAt vem da listagem (dataEmissao) — salvo no mapa para evitar chamadas extras
router.post('/backfill-nf-values', async (_req: Request, res: Response) => {
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connectedCompanies.length === 0) {
    return res.status(401).json({ error: 'Nenhuma empresa conectada ao Bling.' })
  }

  const ordersToFill = await prisma.order.findMany({
    where: { OR: [{ nfValue: null }, { nfIssuedAt: null }], nfNumber: { not: null }, tipoEnvio: { not: 'DEVOLUCAO' as const }, },
    select: { id: true, nfNumber: true, senderCnpj: true },
  })

  if (ordersToFill.length === 0) {
    return res.json({ message: 'Todos os pedidos já têm valor e data de emissão preenchidos.', atualizados: 0 })
  }

  console.log(`[BackfillValues] ${ordersToFill.length} pedidos para preencher`)

  // Monta mapa nfNum|companyCnpj → { blingId, dataEmissao } paginando listagem
  const nfIdMap: Record<string, { blingId: number; companyKey: string; dataEmissao?: string }> = {}
  const nfNumbersNeeded = new Set(ordersToFill.map((o) => String(parseInt(o.nfNumber!, 10))))

  const dataInicio = new Date()
  dataInicio.setDate(dataInicio.getDate() - 365)
  const dataInicioStr = dataInicio.toISOString().slice(0, 10)

  for (const companyKey of connectedCompanies) {
    const company = COMPANIES[companyKey]
    let pagina = 1

    while (true) {
      try {
        const data = (await blingGet(companyKey, `/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${dataInicioStr}`)) as BlingListResponse
        const nfes: BlingNFe[] = data?.data ?? []
        if (nfes.length === 0) break

        for (const nf of nfes) {
          const numSemZero = String(parseInt(String(nf.numero), 10))
          if (nfNumbersNeeded.has(numSemZero)) {
            nfIdMap[`${numSemZero}|${company.cnpj}`] = { blingId: nf.id, companyKey, dataEmissao: nf.dataEmissao }
          }
        }

        if (nfes.length < 100) break
        pagina++
        await new Promise((r) => setTimeout(r, 300))
      } catch (err) {
        console.error(`[BackfillValues] Erro ao listar NFs de ${companyKey}:`, err)
        break
      }
    }
    console.log(`[BackfillValues] ${company.name}: ${pagina} páginas escaneadas`)
  }

  console.log(`[BackfillValues] ${Object.keys(nfIdMap).length} NFs encontradas no Bling`)

  let atualizados = 0
  let semDados = 0

  for (const order of ordersToFill) {
    const nfNum = String(parseInt(order.nfNumber!, 10))
    const entry = nfIdMap[`${nfNum}|${order.senderCnpj}`]

    if (!entry) { semDados++; continue }

    try {
      const detail = (await blingGet(entry.companyKey, `/nfe/${entry.blingId}`)) as BlingNFeDetailResponse
      const detailData = detail?.data
      const valorNota = detailData?.valorNota
      const dataEmissaoRaw = entry.dataEmissao ?? detailData?.dataEmissao

      const updates: Record<string, unknown> = {}
      if (valorNota != null) updates.nfValue = valorNota
      if (dataEmissaoRaw) updates.nfIssuedAt = new Date(dataEmissaoRaw)

      if (Object.keys(updates).length === 0) { semDados++; continue }

      await prisma.order.update({ where: { id: order.id }, data: updates })
      console.log(`[BackfillValues] NF ${order.nfNumber}: R$ ${valorNota ?? '-'} | emissão: ${dataEmissaoRaw ?? '-'}`)
      atualizados++
      await new Promise((r) => setTimeout(r, 500))
    } catch (err) {
      console.error(`[BackfillValues] Erro ao buscar detalhe NF ${order.nfNumber}:`, err)
      semDados++
    }
  }

  console.log(`[BackfillValues] Concluído: ${atualizados} atualizados, ${semDados} sem dados`)
  res.json({ message: 'Backfill concluído', atualizados, semDados, total: ordersToFill.length })
})

// POST /api/bling/backfill-nfkey - preenche nfKey (chave de acesso) buscando pelo número da NF
// Body opcional { carrierName: "MODULAR" } para limitar a uma transportadora
router.post('/backfill-nfkey', async (req: Request, res: Response) => {
  const connected = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connected.length === 0) return res.status(401).json({ error: 'Nenhuma empresa conectada.' })

  const cnpjToKey: Record<string, string> = {}
  for (const [key, c] of Object.entries(COMPANIES)) cnpjToKey[c.cnpj] = key

  const carrierName = (req.body as { carrierName?: string }).carrierName
  const orders = await prisma.order.findMany({
    where: {
      nfKey: null,
      tipoEnvio: { not: 'DEVOLUCAO' },
      nfNumber: { not: null },
      senderCnpj: { not: null },
      ...(carrierName ? { carrier: { name: { contains: carrierName, mode: 'insensitive' } } } : {}),
    },
    select: { id: true, nfNumber: true, senderCnpj: true },
    take: 300,
  })
  if (orders.length === 0) return res.json({ message: 'Nada para preencher', atualizados: 0 })

  // Pagina a listagem do Bling por empresa, mapeando numero → chaveAcesso (sem N chamadas de detalhe)
  const needed = new Set(orders.map(o => String(parseInt(o.nfNumber!, 10))))
  const keyMap: Record<string, string> = {} // `${num}|${cnpj}` → chaveAcesso
  const dataInicio = new Date(); dataInicio.setDate(dataInicio.getDate() - 365)
  const dataInicioStr = dataInicio.toISOString().slice(0, 10)

  for (const companyKey of connected) {
    const company = COMPANIES[companyKey]
    let pagina = 1
    while (true) {
      try {
        const data = (await blingGet(companyKey, `/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${dataInicioStr}`)) as BlingListResponse
        const nfes = data?.data ?? []
        if (nfes.length === 0) break
        for (const nf of nfes) {
          const num = String(parseInt(String(nf.numero), 10))
          const chave = (nf as { chaveAcesso?: string }).chaveAcesso
          if (needed.has(num) && chave) keyMap[`${num}|${company.cnpj}`] = chave
        }
        if (nfes.length < 100) break
        pagina++
        await new Promise(r => setTimeout(r, 300))
      } catch { break }
    }
  }

  let atualizados = 0, semDados = 0
  for (const order of orders) {
    const num = String(parseInt(order.nfNumber!, 10))
    const chave = keyMap[`${num}|${order.senderCnpj}`]
    if (!chave) { semDados++; continue }
    await prisma.order.update({ where: { id: order.id }, data: { nfKey: chave } })
    atualizados++
  }
  res.json({ message: 'Backfill nfKey concluído', atualizados, semDados, total: orders.length })
})

// POST /api/bling/backfill-link-danfe - preenche linkDanfe nos pedidos sem o link
router.post('/backfill-link-danfe', async (req: Request, res: Response) => {
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connectedCompanies.length === 0) return res.status(401).json({ error: 'Nenhuma empresa conectada.' })

  const cnpjToKey: Record<string, string> = {}
  for (const [key, c] of Object.entries(COMPANIES)) cnpjToKey[c.cnpj] = key

  // Limite opcional via body para teste (ex: { orderNumber: "AVIC-NF-010566" })
  const orderNumber = (req.body as { orderNumber?: string }).orderNumber
  const where = orderNumber
    ? { orderNumber }
    : { linkDanfe: null, nfNumber: { not: null }, senderCnpj: { not: null }, tipoEnvio: { not: 'DEVOLUCAO' as const }, }

  const orders = await prisma.order.findMany({
    where, select: { id: true, nfNumber: true, senderCnpj: true, orderNumber: true },
    take: orderNumber ? 1 : 500,
  })
  if (orders.length === 0) return res.json({ message: 'Nada para preencher', atualizados: 0, semDados: 0, total: 0 })

  // Mapa numero→blingId paginando a listagem por empresa (mesmo método do backfill-recipient)
  const nfNumbersNeeded = new Set(orders.map(o => String(parseInt(o.nfNumber!, 10))))
  const idMap: Record<string, number> = {} // chave: `${numSemZero}|${cnpj}`
  const dataInicio = new Date(); dataInicio.setDate(dataInicio.getDate() - 365)
  const dataInicioStr = dataInicio.toISOString().slice(0, 10)

  for (const companyKey of connectedCompanies) {
    const company = COMPANIES[companyKey]
    let pagina = 1
    while (true) {
      try {
        const data = (await blingGet(companyKey, `/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${dataInicioStr}`)) as BlingListResponse
        const nfes = data?.data ?? []
        if (nfes.length === 0) break
        for (const nf of nfes) {
          const num = String(parseInt(String(nf.numero), 10))
          if (nfNumbersNeeded.has(num) && nf.id) idMap[`${num}|${company.cnpj}`] = nf.id
        }
        if (nfes.length < 100) break
        pagina++
        await new Promise((r) => setTimeout(r, 300))
      } catch { break }
    }
  }

  let atualizados = 0, semDados = 0
  for (const order of orders) {
    const num = String(parseInt(order.nfNumber!, 10))
    const companyKey = order.senderCnpj ? cnpjToKey[order.senderCnpj] : undefined
    const blingId = idMap[`${num}|${order.senderCnpj}`]
    if (!companyKey || !blingId) { semDados++; continue }
    try {
      const detail = (await blingGet(companyKey, `/nfe/${blingId}`)) as BlingNFeDetailResponse
      const linkDanfe = detail?.data?.linkDanfe ?? null
      if (!linkDanfe) { semDados++; continue }
      await prisma.order.update({ where: { id: order.id }, data: { linkDanfe } })
      atualizados++
      await new Promise((r) => setTimeout(r, 400))
    } catch {
      semDados++
    }
  }

  res.json({ message: 'Backfill linkDanfe concluído', atualizados, semDados, total: orders.length })
})

// POST /api/bling/backfill-recipient-cnpj - preenche recipientCnpj nos pedidos existentes
// destinatario.numeroDocumento já vem na listagem — sem chamadas extras
router.post('/backfill-recipient-cnpj', async (_req: Request, res: Response) => {
  const connectedCompanies = Object.keys(COMPANIES).filter((key) => !!tokens[key])
  if (connectedCompanies.length === 0) {
    return res.status(401).json({ error: 'Nenhuma empresa conectada ao Bling.' })
  }

  const ordersToFill = await prisma.order.findMany({
    where: { recipientCnpj: null, nfNumber: { not: null }, tipoEnvio: { not: 'DEVOLUCAO' as const }, },
    select: { id: true, nfNumber: true, senderCnpj: true },
  })

  if (ordersToFill.length === 0) {
    return res.json({ message: 'Todos os pedidos já têm recipientCnpj preenchido.', atualizados: 0 })
  }

  console.log(`[BackfillRecipient] ${ordersToFill.length} pedidos para preencher`)

  // Mapa nfNum|senderCnpj → recipientCnpj (digits only)
  const cnpjMap: Record<string, string> = {}
  const nfNumbersNeeded = new Set(ordersToFill.map((o) => String(parseInt(o.nfNumber!, 10))))

  const dataInicio = new Date()
  dataInicio.setDate(dataInicio.getDate() - 365)
  const dataInicioStr = dataInicio.toISOString().slice(0, 10)

  for (const companyKey of connectedCompanies) {
    const company = COMPANIES[companyKey]
    let pagina = 1
    while (true) {
      try {
        const data = (await blingGet(companyKey, `/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${dataInicioStr}`)) as BlingListResponse
        const nfes: BlingNFe[] = data?.data ?? []
        if (nfes.length === 0) break
        for (const nf of nfes) {
          const numSemZero = String(parseInt(String(nf.numero), 10))
          const docRaw = (nf.contato?.numeroDocumento ?? nf.destinatario?.numeroDocumento)?.replace(/\D/g, '')
          if (nfNumbersNeeded.has(numSemZero) && docRaw) {
            cnpjMap[`${numSemZero}|${company.cnpj}`] = docRaw
          }
        }
        if (nfes.length < 100) break
        pagina++
        await new Promise((r) => setTimeout(r, 300))
      } catch (err) {
        console.error(`[BackfillRecipient] Erro ao listar NFs de ${companyKey}:`, err)
        break
      }
    }
    console.log(`[BackfillRecipient] ${company.name}: ${pagina} páginas escaneadas`)
  }

  console.log(`[BackfillRecipient] ${Object.keys(cnpjMap).length} NFs com destinatário encontradas`)

  let atualizados = 0
  let semDados = 0

  for (const order of ordersToFill) {
    const key = `${String(parseInt(order.nfNumber!, 10))}|${order.senderCnpj}`
    const recipientCnpj = cnpjMap[key]
    if (!recipientCnpj) { semDados++; continue }
    await prisma.order.update({ where: { id: order.id }, data: { recipientCnpj } })
    atualizados++
  }

  console.log(`[BackfillRecipient] Concluído: ${atualizados} atualizados, ${semDados} sem dados`)
  res.json({ message: 'Backfill concluído', atualizados, semDados, total: ordersToFill.length })
})

// POST /api/bling/disconnect/:company - desconecta uma empresa
router.post('/disconnect/:company', async (req: Request, res: Response) => {
  await deleteToken(req.params.company)
  res.json({ message: 'Desconectado' })
})

interface BlingNFe {
  id: number
  numero: number
  valor?: number
  dataEmissao?: string
  chaveAcesso?: string
  contato?: { nome?: string; email?: string; telefone?: string; numeroDocumento?: string }
  destinatario?: { numeroDocumento?: string; nome?: string }
  transportador?: { nome?: string; cpfCnpj?: string }
  naturezaOperacao?: { id?: number }
  situacao?: number
}

interface BlingListResponse {
  data?: BlingNFe[]
}

interface BlingNFeDetailResponse {
  data?: {
    transporte?: {
      transportador?: { numeroDocumento?: string; nome?: string }
    }
    valorNota?: number
    dataEmissao?: string
    linkDanfe?: string
    linkPDF?: string
    chaveAcesso?: string
    // venda por marketplace: campo fiscal obrigatório, traz o CNPJ do intermediador.
    // Balcão e Loja Integrada vêm com ele vazio — é o que separa os canais.
    intermediador?: { cnpj?: string; nomeUsuario?: string }
    // id do pedido no marketplace. No ML tem 14+ dígitos (ex: 2000019353106254)
    numeroPedidoLoja?: string | number
  }
}

// POST /api/bling/cleanup-none-carriers
// Remove pedidos PENDING com transportadoras sem API (trackingSystem=NONE) e sem eventos de rastreio
router.post('/cleanup-none-carriers', async (_req: Request, res: Response) => {
  const { TrackingSystem } = await import('@prisma/client')
  const pedidos = await prisma.order.findMany({
    where: {
      status: 'PENDING',
      lastTracking: null,
      carrier: { trackingSystem: TrackingSystem.NONE },
    },
    select: { id: true, orderNumber: true },
  })

  if (pedidos.length === 0) return res.json({ message: 'Nenhum pedido para limpar.', removidos: 0 })

  const ids = pedidos.map(p => p.id)
  await prisma.order.deleteMany({ where: { id: { in: ids } } })

  console.log(`[Cleanup] ${pedidos.length} pedidos PENDING sem rastreio removidos (carriers NONE)`)
  res.json({ message: 'Limpeza concluída', removidos: pedidos.length, exemplos: pedidos.slice(0, 5).map(p => p.orderNumber) })
})

// POST /api/bling/mark-old-pending-delivered
// Marca como DELIVERED pedidos PENDING sem rastreio emitidos antes de uma data de corte
router.post('/mark-old-pending-delivered', async (req: Request, res: Response) => {
  const cutoffStr = (req.body as { cutoff?: string }).cutoff ?? '2026-04-01'
  const cutoff = new Date(cutoffStr)

  const orders = await prisma.order.findMany({
    where: {
      status: 'PENDING',
      lastTracking: null,
      shippedAt: null,
      tipoEnvio: { not: 'DEVOLUCAO' },
      nfIssuedAt: { lt: cutoff },
    },
    select: { id: true, orderNumber: true, nfIssuedAt: true },
  })

  if (orders.length === 0) return res.json({ message: 'Nenhum pedido para marcar.', marcados: 0 })

  for (const order of orders) {
    await prisma.order.update({
      where: { id: order.id },
      data: {
        status: 'DELIVERED',
        deliveredAt: new Date(),
        lastTracking: 'Marcado como entregue (NF antiga sem dados de rastreio disponíveis)',
        statusHistory: {
          create: { status: 'DELIVERED', note: `NF emitida em ${order.nfIssuedAt?.toLocaleDateString('pt-BR')} — marcada automaticamente após 60+ dias sem rastreio` }
        }
      }
    })
  }

  console.log(`[Admin] ${orders.length} pedidos antigos marcados como ENTREGUE (corte: ${cutoffStr})`)
  res.json({ message: 'Concluído', marcados: orders.length, cutoff: cutoffStr, exemplos: orders.slice(0, 5).map(o => o.orderNumber) })
})

export { publicRouter as blingPublicRouter }
export default router
