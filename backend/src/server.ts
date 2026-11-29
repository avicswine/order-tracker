import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import cron from 'node-cron'
import path from 'path'
import carriersRouter from './routes/carriers'
import ordersRouter from './routes/orders'
import trackingRouter, { runTrackingSync } from './routes/tracking'
import blingRouter, { blingPublicRouter, loadTokensFromDB, runBlingSync } from './routes/bling'
import authRouter from './routes/auth'
import publicRouter from './routes/public'
import setupRouter from './routes/setup'
import whatsappRouter from './routes/whatsapp'
import notificationsRouter from './routes/notifications'
import pendenciasRouter from './routes/pendencias'
import difalRouter from './routes/difal'
import difalExternoRouter from './routes/difalExterno'
import pendenciasExternoRouter from './routes/pendenciasExterno'
import mlRouter, { mlPublicRouter } from './routes/ml'
import { syncMlClaims, mlAtualizarPendentes, mlVarrerMensagens, mlRecuperarNotificacoesPerdidas, mlReconciliarClaims } from './services/mercadolivre'
import { reconciliarPendenciasEntregues } from './services/pendencias'
import { notificarAtrasosTransportadora } from './services/notifier'
import { cicloEnviosMl } from './services/mlEnvios'
import { rodarRotinaDifal } from './services/difal/rotinaDiaria'
import { HORA_ROTINA_DIFAL } from './services/difal/guias'
import separacaoRouter from './routes/separacao'
import { iniciarSyncPeriodico as iniciarSyncSeparacao } from './services/separacao/tarefas'
import { requireAuth } from './middleware/auth'
import { initWhatsApp, destroyAll } from './services/whatsapp'
import { prisma } from './lib/prisma'

const app = express()
const PORT = process.env.PORT || 3001
const isProd = process.env.NODE_ENV === 'production'

// Railway usa proxy reverso — necessário para express-rate-limit funcionar corretamente
app.set('trust proxy', 1)

// Headers de segurança HTTP
app.use(helmet({
  contentSecurityPolicy: false, // desativado para não quebrar o frontend React
  crossOriginEmbedderPolicy: false,
}))

// Rate limit geral — 300 req/min por IP (proteção contra flood)
app.use(rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas requisições. Tente novamente em 1 minuto.' },
}))

// Domínios dos clientes (rastreio.avicswine.com.br, rastreio.agrogranja.com.br): só o portal de rastreio.
// Qualquer outra página nesses endereços vai para /portal/ — o painel fica no endereço do Railway.
app.use((req, res, next) => {
  if (!req.hostname.startsWith('rastreio.')) return next()
  if (req.path === '/portal' || req.path.startsWith('/portal/') ||req.path.startsWith('/api/public') || req.path === '/api/health') return next()
  res.redirect(302, '/portal/')
})

// Em produção serve o frontend buildado — sem CORS necessário
if (isProd) {
  const frontendDist = path.join(__dirname, '../../frontend/dist')
  app.use(express.static(frontendDist))
} else {
  app.use(cors({ origin: [process.env.FRONTEND_URL || 'http://localhost:5173', 'http://localhost:5174'] }))
}

// Foto da etiqueta DANFE (OCR) precisa de um limite maior — tem que vir ANTES do parser global,
// senão o express.json padrão (100kb) rejeita a imagem com 413.
app.use('/api/separacao/tarefas/ler-danfe', express.json({ limit: '12mb' }))
app.use(express.json())

app.use('/api/auth', authRouter)
app.use('/api/setup', setupRouter)
app.use('/api/public', publicRouter)
app.use('/api/bling', blingPublicRouter)
app.use('/api/carriers', requireAuth, carriersRouter)
app.use('/api/orders', requireAuth, ordersRouter)
app.use('/api/bling', requireAuth, blingRouter)
app.use('/api/tracking', requireAuth, trackingRouter)
app.use('/api/whatsapp', requireAuth, whatsappRouter)
app.use('/api/notifications', requireAuth, notificationsRouter)
app.use('/api/pendencias', requireAuth, pendenciasRouter)
app.use('/api/difal-externo', difalExternoRouter) // leitura do DIFAL pago para o cmvsync (chave própria)
app.use('/api/pendencias-externo', pendenciasExternoRouter) // pendências abertas pelo cmvsync (mesma chave)
app.use('/api/difal', requireAuth, difalRouter)
app.use('/api/ml', mlPublicRouter) // callback OAuth do ML (público — o navegador chega sem JWT)
app.use('/api/ml', requireAuth, mlRouter)
app.use('/api/separacao', separacaoRouter) // auth própria (operador + PIN) dentro do router

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() })
})

// Em produção: serve o portal do cliente em /portal, o app de separação em /separacao e o painel em tudo mais
if (isProd) {
  const portalDist = path.join(__dirname, '../../customer-portal/dist')
  const separacaoDist = path.join(__dirname, '../../separacao/dist')
  const frontendDist = path.join(__dirname, '../../frontend/dist')
  app.use('/portal', express.static(portalDist))
  app.get('/portal/*', (_req, res) => res.sendFile(path.join(portalDist, 'index.html')))
  app.use('/separacao', express.static(separacaoDist))
  app.get('/separacao/*', (_req, res) => res.sendFile(path.join(separacaoDist, 'index.html')))
  app.get('*', (_req, res) => res.sendFile(path.join(frontendDist, 'index.html')))
}

app.listen(Number(PORT), '0.0.0.0', () => {
  console.log(`Server running on http://localhost:${PORT}`)

  // Carrega tokens do banco na inicialização (sem disparar sync)
  loadTokensFromDB()
    .catch(err => console.error('[Startup] Erro ao carregar tokens:', err))

  // Inicia instâncias WhatsApp (AVIC + AGRO)
  initWhatsApp()

  // Sincronização automática a cada 2 horas: importa NFs novas do Bling + atualiza rastreamento
  cron.schedule('0 */2 * * *', async () => {
    console.log('[Cron] Iniciando sync Bling...')
    const bling = await runBlingSync()
    console.log(`[Cron] Bling concluído — criados: ${bling.totalCriados}, ignorados: ${bling.totalIgnorados}`)

    console.log('[Cron] Iniciando sync de rastreamento...')
    const tracking = await runTrackingSync()
    console.log(`[Cron] Rastreamento concluído — atualizados: ${tracking.atualizados}, erros: ${tracking.erros}, total: ${tracking.total}`)

    console.log('[Cron] Iniciando sync de reclamações ML...')
    const ml = await syncMlClaims()
    console.log(`[Cron] ML concluído — pendências criadas: ${ml.criadas}${ml.erros.length ? `, erros: ${ml.erros.length}` : ''}`)
  })
  console.log('[Cron] Sync automático agendado a cada 2 horas (Bling + rastreamento)')

  // Avisos de ATRASO às transportadoras: uma rodada por dia, 08:30 (antes saíam
  // junto do sync de rastreio, a cada 2h, enchendo o WhatsApp do responsável).
  cron.schedule('30 8 * * *', () => {
    notificarAtrasosTransportadora().catch(err => console.error('[Cron] Avisos de atraso:', err))
  }, { timezone: 'America/Sao_Paulo' })

  // Reclamações ML: o webhook (/api/ml/notificacoes) atualiza na hora; esta
  // reconciliação a cada 30 min é a rede de segurança para avisos perdidos.
  cron.schedule('*/30 * * * *', () => {
    mlReconciliarClaims().catch(err => console.error('[Cron] Reconciliação claims ML:', err))
    reconciliarPendenciasEntregues().catch(err => console.error('[Cron] Pendências entregues:', err))
  })
  setTimeout(() => {
    mlReconciliarClaims().catch(err => console.error('[Startup] Reconciliação claims ML:', err))
    reconciliarPendenciasEntregues().catch(err => console.error('[Startup] Pendências entregues:', err))
  }, 60000)

  // Mensagens pós-venda ML sem resposta: checagem leve a cada 10 min + varredura
  // completa (30 dias) uma vez ao dia. Na 1ª subida (tabela vazia), varre já.
  cron.schedule('*/10 * * * *', () => {
    mlAtualizarPendentes().catch(err => console.error('[Cron] Mensagens ML:', err))
  })
  cron.schedule('40 7 * * *', () => {
    mlVarrerMensagens(30).catch(err => console.error('[Cron] Varredura mensagens ML:', err))
  })
  setTimeout(async () => {
    try {
      const total = await prisma.mlConversaPendente.count()
      if (total === 0) await mlVarrerMensagens(30)
    } catch (err) { console.error('[Startup] Varredura mensagens ML:', err) }
  }, 30000)

  // ME1: avisa o ML quando a transportadora despacha/entrega (obrigação do vendedor).
  // Só liga com ML_ENVIOS_AUTO=1 — sem a variável, roda apenas sob demanda pelo painel.
  if (process.env.ML_ENVIOS_AUTO === '1') {
    cron.schedule('15,45 * * * *', () => {
      cicloEnviosMl(false)
        .then(r => {
          if (r.vinculados || r.processados) {
            console.log(`[Cron ME1] vinculados: ${r.vinculados}, notificados: ${r.processados}`)
          }
        })
        .catch(err => console.error('[Cron ME1]', err))
    })
    console.log('[Cron] ME1: avisos de envio ao Mercado Livre a cada 30 min')
  } else {
    console.log('[Cron] ME1: automático DESLIGADO (defina ML_ENVIOS_AUTO=1 para ativar)')
  }

  // Notificações do ML que não conseguimos receber (serviço fora do ar): o ML guarda 2
  // dias. De hora em hora buscamos e colocamos na fila que o cmvsync consome.
  cron.schedule('35 * * * *', () => {
    mlRecuperarNotificacoesPerdidas().catch(err => console.error('[ML notif] perdidas:', err))
  })

  // DIFAL: rotina diária às 16h (dias úteis; o pessoal sai às 17h) com resumo no WhatsApp. Só liga com DIFAL_ROTINA=1;
  // DIFAL_ROTINA_ENVIAR=1 também gera e envia os lotes ao portal GNRE (o pagamento continua manual).
  if (process.env.DIFAL_ROTINA === '1') {
    cron.schedule(`0 ${HORA_ROTINA_DIFAL} * * *`, () => {
      rodarRotinaDifal(prisma, { simulacao: false, agendada: true })
        .then(r => { if (r.pulou) console.log(`[Cron DIFAL] pulou: ${r.pulou}`) })
        // só a mensagem: o objeto de erro do banco pode repetir dados da nota (LGPD)
        .catch(err => console.error('[Cron DIFAL] rotina falhou:', String((err as Error).message).split('\n')[0]))
    }, { timezone: 'America/Sao_Paulo' })
    console.log(`[Cron] DIFAL: rotina diária às ${HORA_ROTINA_DIFAL}h (${process.env.DIFAL_ROTINA_ENVIAR === '1' ? 'completa: gera e envia lotes' : 'só aviso'})`)
  } else {
    console.log('[Cron] DIFAL: rotina diária DESLIGADA (defina DIFAL_ROTINA=1 para ativar)')
  }

  // Módulo de separação: busca NFs novas do dia no intervalo configurado (padrão 3 min)
  iniciarSyncSeparacao()

  // Batch ENVIADO disponível via POST /api/notifications/batch-enviado (uso único)
})

export default app
