/**
 * Liga os envios da Frenet às notas do Order Tracker e guarda o código de rastreio no pedido.
 *
 * O `orderId` do envio na Frenet é o número do PEDIDO DE VENDA no Bling (envios criados pela integração nativa).
 * Do pedido chega-se à NF: pedido → notaFiscal.id → número da NF → pedido do Order Tracker `EMPRESA-NF-<número>`.
 * Envio criado à mão no painel da Frenet (garantia, bonificação, conserto) vem com um identificador interno (UUID)
 * e sem pedido: fica para a ligação manual (outra etapa).
 *
 * Economia de chamadas: cada envio é ligado uma vez só (`frenetShipmentId` no pedido); o Bling é consultado só
 * para os envios ainda não ligados, e a lista de pedidos de venda é lida uma vez por empresa e rodada.
 */
import { prisma } from '../lib/prisma'
import { blingGet, importarNfPelaFrenet } from '../routes/bling'
import { EMPRESAS_FRENET, listarEnviosComCodigo, tokenDaConta, type EmpresaFrenet } from './frenet'

/** empresa → chave da conta no Bling (COMPANIES em routes/bling.ts) */
const CHAVE_BLING: Record<EmpresaFrenet, string> = { AVIC: 'avic', AGRO: 'agrogranja', EQUI: 'equipage' }
/** pedidos de venda dos últimos dias que valem a busca (os envios lidos são os mais recentes) */
const DIAS_PEDIDOS = 45
const MAX_PAGINAS_PEDIDOS = 5
/** por rodada e empresa, no máximo estes pedidos detalhados no Bling (2 chamadas cada), com pausa entre eles */
const MAX_DETALHES_POR_RODADA = 30
const PAUSA_BLING_MS = 350
/** envio que não ligou (nota fora do Order Tracker, pedido sem NF…) só é tentado de novo depois disso */
const ESPERA_NOVA_TENTATIVA_MS = 24 * 3600000
/** shipmentId → hora da última tentativa sem sucesso (em memória: zera num novo deploy, o que é aceitável) */
const tentadoEm = new Map<string, number>()
const pausa = () => new Promise((ok) => setTimeout(ok, PAUSA_BLING_MS))
/** nota emitida há mais que isso ao ganhar o código: o primeiro rastreio não avisa o cliente (seria aviso atrasado) */
const DIAS_SEM_AVISO_RETROATIVO = 3

type PedidoLista = { id?: number; numero?: number | string }

async function idsDosPedidos(chaveBling: string, procurados: Set<string>): Promise<Map<string, number>> {
  const ids = new Map<string, number>()
  const inicio = new Date(Date.now() - DIAS_PEDIDOS * 86400000).toISOString().slice(0, 10)
  let semNumero = 0
  for (let pagina = 1; pagina <= MAX_PAGINAS_PEDIDOS && ids.size < procurados.size; pagina++) {
    if (pagina > 1) await pausa()
    const r = (await blingGet(chaveBling, `/pedidos/vendas?pagina=${pagina}&limite=100&dataInicial=${inicio}`)) as { data?: PedidoLista[] }
    const lista = r?.data ?? []
    for (const p of lista) {
      if (p.numero == null) { semNumero++; continue }
      const numero = String(p.numero)
      if (procurados.has(numero) && p.id) ids.set(numero, p.id)
    }
    if (lista.length < 100) break
  }
  if (semNumero) console.warn(`[Frenet] Bling (${chaveBling}): ${semNumero} pedido(s) da lista sem o campo "numero" — a ligação depende dele`)
  return ids
}

/** NF do pedido de venda: número e id no Bling (null se o pedido ainda não tem nota ou não é o pedido procurado). */
async function nfDoPedido(chaveBling: string, idPedido: number, numeroEsperado: string): Promise<{ numero: string; id: number } | null> {
  const det = (await blingGet(chaveBling, `/pedidos/vendas/${idPedido}`)) as { data?: { numero?: number | string; notaFiscal?: { id?: number } } }
  // confere que é mesmo o pedido do envio antes de ligar (protege contra pedido trocado)
  if (String(det?.data?.numero ?? '') !== numeroEsperado) return null
  const idNf = det?.data?.notaFiscal?.id
  if (!idNf) return null
  const nfe = (await blingGet(chaveBling, `/nfe/${idNf}`)) as { data?: { numero?: number | string } }
  return nfe?.data?.numero != null ? { numero: String(nfe.data.numero), id: idNf } : null
}

/**
 * Transportadora do pedido importado pela Frenet: uma das marcadas FRENET, conforme o serviço do envio
 * (J&T para JTE_*; a Frenet/Correios — LITHIUM SOFTWARE — para os códigos dos Correios). null se nenhuma está marcada.
 */
async function transportadoraFrenet(servico: string): Promise<string | null> {
  const marcadas = await prisma.carrier.findMany({ where: { trackingSystem: 'FRENET' }, select: { id: true, name: true }, orderBy: { name: 'asc' } })
  const preferida = servico.startsWith('JTE')
    ? marcadas.find((c) => /J\s*&\s*T/i.test(c.name))
    : marcadas.find((c) => /LITHIUM|CORREIO/i.test(c.name))
  return (preferida ?? marcadas[0])?.id ?? null
}

export async function vincularEnviosFrenet(): Promise<void> {
  for (const empresa of EMPRESAS_FRENET) {
    if (!tokenDaConta(empresa)) continue
    try {
      const envios = await listarEnviosComCodigo(empresa)
      if (!envios.length) continue
      const ligados = new Set((await prisma.order.findMany({
        where: { frenetShipmentId: { in: envios.map((e) => e.shipmentId) } }, select: { frenetShipmentId: true },
      })).map((o) => o.frenetShipmentId))
      // só os de pedido do Bling (número) e recentes; os criados à mão (UUID) ficam para a ligação manual;
      // quem já tentou e não ligou espera 24h (cada tentativa custa chamadas ao Bling)
      const limiteData = Date.now() - DIAS_PEDIDOS * 86400000
      const pendentes = envios
        .filter((e) => !ligados.has(e.shipmentId) && /^\d+$/.test(e.pedido))
        .filter((e) => !e.alteradoEm || e.alteradoEm.getTime() >= limiteData)
        .filter((e) => Date.now() - (tentadoEm.get(e.shipmentId) ?? 0) >= ESPERA_NOVA_TENTATIVA_MS)
        .slice(0, MAX_DETALHES_POR_RODADA)
      if (!pendentes.length) continue

      const chave = CHAVE_BLING[empresa]
      const idPorNumero = await idsDosPedidos(chave, new Set(pendentes.map((e) => e.pedido)))
      let ligadosAgora = 0
      let importadosAgora = 0
      const motivos = { pedidoNaoAchado: 0, semNota: 0, semTransportadoraFrenet: 0 }
      for (const e of pendentes) {
        // marca a tentativa já: se não ligar, só volta daqui a 24h; se ligar, sai da lista pelo frenetShipmentId
        tentadoEm.set(e.shipmentId, Date.now())
        const idPedido = idPorNumero.get(e.pedido)
        if (!idPedido) { motivos.pedidoNaoAchado++; continue }
        await pausa()
        const nfBling = await nfDoPedido(chave, idPedido, e.pedido)
        if (!nfBling) { motivos.semNota++; continue }
        const nf = nfBling.numero
        // o número da NF pode vir com ou sem zeros à esquerda: procura nos dois formatos
        const semZeros = nf.replace(/^0+/, '')
        let pedido = await prisma.order.findFirst({
          where: { orderNumber: { in: [...new Set([`${empresa}-NF-${nf}`, `${empresa}-NF-${semZeros.padStart(6, '0')}`, `${empresa}-NF-${semZeros}`])] } },
          select: { id: true, orderNumber: true, nfIssuedAt: true, trackingCode: true },
        })
        if (!pedido) {
          // NF fora do Order Tracker (transportador errado, vazio ou sem rastreio): a etiqueta da Frenet prova
          // que foi enviada — importa a NF do Bling com a transportadora da Frenet
          const transportadora = await transportadoraFrenet(e.servico)
          if (!transportadora) { motivos.semTransportadoraFrenet++; continue }
          await pausa()
          const importado = await importarNfPelaFrenet(chave, nfBling.id, transportadora)
          if (!importado) { motivos.semNota++; continue }
          pedido = { ...importado, trackingCode: null }
          importadosAgora++
          console.log(`[Frenet] ${importado.orderNumber}: NF importada pela Frenet (transportador da nota fora do rastreio)`)
        }
        const antiga = !!pedido.nfIssuedAt && Date.now() - pedido.nfIssuedAt.getTime() > DIAS_SEM_AVISO_RETROATIVO * 86400000
        await prisma.order.update({
          where: { id: pedido.id },
          data: {
            trackingCode: e.codigo, trackingUrl: e.url, frenetShipmentId: e.shipmentId, frenetServico: e.servico,
            ...(antiga && !pedido.trackingCode && { silenciarProximoAviso: true }),
          },
        })
        ligadosAgora++
        tentadoEm.delete(e.shipmentId)
        console.log(`[Frenet] ${pedido.orderNumber}: envio ${e.shipmentId} ligado (código ${e.codigo}, ${e.servico})${antiga ? ' — sem aviso retroativo' : ''}`)
      }
      console.log(`[Frenet] ${empresa}: ${ligadosAgora} envio(s) ligado(s) agora (${importadosAgora} com NF importada pela Frenet) · `
        + `não ligados: ${motivos.pedidoNaoAchado} pedido não achado no Bling, ${motivos.semNota} pedido sem NF, `
        + `${motivos.semTransportadoraFrenet} sem transportadora marcada "Frenet"`)
    } catch (err) {
      console.error(`[Frenet] ${empresa}: erro ao ligar envios:`, err instanceof Error ? err.message : err)
    }
  }
}
