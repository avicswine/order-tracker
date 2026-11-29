/**
 * Pendências abertas pelo cmvsync (botão "Abrir pendência" na conversa do Mercado Livre), aprovado pelo José em
 * 29/11/2026. O cmvsync manda a venda (order/carrinho do ML), o tipo e a observação; aqui se acha o pedido, o cliente
 * e a NF, e a pendência passa a acompanhar as notas emitidas para resolver o caso (services/pendenciaEnvios.ts).
 * Protegido pela mesma chave do DIFAL pago (DIFAL_CHAVE_CMVSYNC); sem ela, as rotas ficam desligadas.
 */
import { Router, Request, Response } from 'express'
import { PendenciaOrigem, PendenciaTipo } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { chaveConfere } from './difalExterno'
import { listarEmpresasBling } from './bling'
import { ligarNotasRecentes, situacaoDaPendencia } from '../services/pendenciaEnvios'

const router = Router()

/** empresa no cmvsync → chave no Bling do order-tracker */
const EMPRESA_BLING: Record<string, string> = { AVIC: 'avic', AGRO: 'agrogranja' }
const TIPOS_DO_CMVSYNC: PendenciaTipo[] = ['ITEM_FALTANTE', 'ITEM_TROCADO', 'DEFEITO', 'DEVOLUCAO']
/** consulta de situação: no máximo esta quantidade de vendas por chamada */
const MAX_VENDAS_POR_CONSULTA = 200

const ENVIOS = { select: { nfNumber: true, status: true, tipoEnvio: true, nfIssuedAt: true } }

router.use((req, res, next) => {
  if (!chaveConfere(req.header('x-chave-cmvsync'))) return res.status(401).json({ erro: 'chave inválida' })
  next()
})

// POST /api/pendencias-externo { empresa: AVIC|AGRO, orderId, packId?, tipo, descricao?, comprador?, documento? }
router.post('/', async (req: Request, res: Response) => {
  const { empresa, tipo } = req.body ?? {}
  const ids = [req.body?.orderId, req.body?.packId].map((v) => String(v ?? '').trim()).filter(Boolean)
  const cnpj = listarEmpresasBling().find((e) => e.key === EMPRESA_BLING[String(empresa)])?.cnpj
  if (!cnpj || ids.length === 0 || !TIPOS_DO_CMVSYNC.includes(tipo)) {
    return res.status(400).json({ erro: 'informe empresa (AVIC/AGRO), orderId e tipo (ITEM_FALTANTE, ITEM_TROCADO, DEFEITO ou DEVOLUCAO)' })
  }
  try {
    // clique duplo / pendência igual já aberta para a mesma venda: devolve a que existe
    const existente = await prisma.pendencia.findFirst({
      where: { senderCnpj: cnpj, tipo, status: { not: 'RESOLVIDA' }, OR: [{ mlOrderId: { in: ids } }, { mlPackId: { in: ids } }] },
      include: { envios: ENVIOS },
    })
    if (existente) return res.json({ id: existente.id, jaExistia: true, nf: existente.nfNumber, situacao: situacaoDaPendencia(existente) })

    // a venda no painel (o Bling guarda a order ou o carrinho do ML como número da loja)
    const venda = await prisma.order.findFirst({
      where: { tipoEnvio: 'VENDA', mlOrderId: { in: ids } },
      select: { id: true, nfNumber: true, customerName: true, recipientCnpj: true, senderCnpj: true },
      orderBy: { createdAt: 'desc' },
    })
    const pendencia = await prisma.pendencia.create({
      data: {
        orderId: venda?.id ?? null,
        nfNumber: venda?.nfNumber ?? null,
        customerName: venda?.customerName ?? (String(req.body.comprador ?? '').trim() || 'Comprador do Mercado Livre'),
        senderCnpj: cnpj,
        tipo,
        // MANUAL: aberta por uma pessoa (a rotina de reclamações do ML só mexe nas de origem MERCADO_LIVRE)
        origem: PendenciaOrigem.MANUAL,
        descricao: String(req.body.descricao ?? '').trim() || null,
        mlOrderId: String(req.body.orderId ?? '').trim() || null,
        mlPackId: String(req.body.packId ?? '').trim() || null,
        clienteDocumento: (venda?.recipientCnpj ?? String(req.body.documento ?? '')).replace(/\D/g, '') || null,
      },
    })
    await ligarNotasRecentes(pendencia)
    const envios = await prisma.order.findMany({ where: { pendenciaId: pendencia.id }, ...ENVIOS })
    console.log(`[Pendencias] Aberta pelo cmvsync (${tipo}) — ${empresa} venda ${ids[0]}${venda ? ` NF ${venda.nfNumber}` : ' (venda fora do painel)'}`)
    res.status(201).json({ id: pendencia.id, jaExistia: false, nf: pendencia.nfNumber, situacao: situacaoDaPendencia({ ...pendencia, envios }) })
  } catch (err) {
    console.error('[Pendencias] Erro ao abrir pelo cmvsync:', err)
    res.status(500).json({ erro: 'falha ao abrir a pendência' })
  }
})

// GET /api/pendencias-externo/situacao?vendas=orderId,packId,... — situação das pendências dessas vendas
router.get('/situacao', async (req: Request, res: Response) => {
  const vendas = String(req.query.vendas ?? '').split(',').map((v) => v.trim()).filter(Boolean).slice(0, MAX_VENDAS_POR_CONSULTA)
  if (vendas.length === 0) return res.json([])
  try {
    const pendencias = await prisma.pendencia.findMany({
      // só as de pós-venda abertas pelo botão (a reclamação do ML tem tela própria no painel)
      where: { tipo: { in: TIPOS_DO_CMVSYNC }, OR: [{ mlOrderId: { in: vendas } }, { mlPackId: { in: vendas } }] },
      include: { envios: ENVIOS },
      orderBy: { createdAt: 'desc' },
    })
    res.json(pendencias.map((p) => ({
      orderId: p.mlOrderId, packId: p.mlPackId, tipo: p.tipo, nf: p.nfNumber,
      situacao: situacaoDaPendencia(p), abertaEm: p.createdAt,
    })))
  } catch (err) {
    console.error('[Pendencias] Erro na consulta do cmvsync:', err)
    res.status(500).json({ erro: 'falha na consulta' })
  }
})

export default router
