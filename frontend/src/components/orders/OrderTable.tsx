import { useState, useRef, useEffect } from 'react'
import type { Order } from '../../types'
import { StatusBadge } from '../ui/Badge'
import { formatDate, SENDER_COMPANIES, getTrackingUrl, DIAS_DEVOLUCAO_PARADA } from '../../lib/utils'
import { TOM_ATRASADO, seloTom } from '../../lib/estilo'
import { Spinner } from '../ui/Spinner'

interface Props {
  orders: Order[]
  isLoading: boolean
  onViewDetails: (order: Order) => void
  meta: { total: number; page: number; limit: number; totalPages: number } | undefined
  onPageChange: (page: number) => void
  sortBy?: 'shippedAt' | 'estimatedDelivery'
  sortOrder?: 'asc' | 'desc'
  onSortChange: (sortBy: 'shippedAt' | 'estimatedDelivery', sortOrder: 'asc' | 'desc') => void
  /** menu ⋮ da linha → "Abrir pendência" (só para quem pode criar pendência) */
  onAbrirPendencia?: (order: Order) => void
}

export function OrderTable({ orders, isLoading, onViewDetails, meta, onPageChange, sortBy, sortOrder, onSortChange, onAbrirPendencia }: Props) {
  // menu ⋮: fica "fixo" na tela (a caixa da tabela tem rolagem e cortaria o menu nas últimas linhas)
  const [menu, setMenu] = useState<{ order: Order; x: number; y: number } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!menu) return
    const fechar = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return
      if (e.type === 'mousedown' && menuRef.current?.contains(e.target as Node)) return
      setMenu(null)
    }
    document.addEventListener('mousedown', fechar)
    document.addEventListener('keydown', fechar)
    window.addEventListener('scroll', fechar, true)
    return () => {
      document.removeEventListener('mousedown', fechar)
      document.removeEventListener('keydown', fechar)
      window.removeEventListener('scroll', fechar, true)
    }
  }, [menu])

  function abrirMenu(order: Order, botao: HTMLElement) {
    if (menu?.order.id === order.id) { setMenu(null); return }
    const r = botao.getBoundingClientRect()
    const ALTURA_MENU = 48
    // perto do pé da tela, abre para cima
    const y = r.bottom + ALTURA_MENU + 8 > window.innerHeight ? r.top - ALTURA_MENU - 4 : r.bottom + 4
    setMenu({ order, x: window.innerWidth - r.right, y })
  }
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [copiedCnpjId, setCopiedCnpjId] = useState<string | null>(null)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyCnpjTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  function copyPhone(orderId: string, phone: string) {
    navigator.clipboard.writeText(phone)
    if (copyTimer.current) clearTimeout(copyTimer.current)
    setCopiedId(orderId)
    copyTimer.current = setTimeout(() => setCopiedId(null), 2000)
  }

  function copyCnpj(orderId: string, cnpj: string) {
    navigator.clipboard.writeText(cnpj.replace(/\D/g, ''))
    if (copyCnpjTimer.current) clearTimeout(copyCnpjTimer.current)
    setCopiedCnpjId(orderId)
    copyCnpjTimer.current = setTimeout(() => setCopiedCnpjId(null), 2000)
  }

  const today = new Date()
  today.setHours(0, 0, 0, 0)

  function handleSort(col: 'shippedAt' | 'estimatedDelivery') {
    if (sortBy === col) {
      onSortChange(col, sortOrder === 'asc' ? 'desc' : 'asc')
    } else {
      onSortChange(col, 'asc')
    }
  }

  function SortIcon({ col }: { col: 'shippedAt' | 'estimatedDelivery' }) {
    if (sortBy !== col) return <span className="ml-1 text-slate-300">↕</span>
    return <span className="ml-1 text-primaria-500">{sortOrder === 'asc' ? '↑' : '↓'}</span>
  }

  if (isLoading) {
    return (
      <div className="estado-carregando">
        <Spinner className="h-8 w-8" />
      </div>
    )
  }

  if (orders.length === 0) {
    return (
      <div className="estado-vazio">
        <svg className="h-12 w-12 text-slate-300" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
            d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
        </svg>
        <p className="font-medium text-slate-700">Nenhum pedido encontrado</p>
        <p className="text-sm">Tente ajustar os filtros aplicados</p>
      </div>
    )
  }

  return (
    <div>
      <div className="tabela-caixa">
        <table className="tabela">
          <thead>
            <tr>
              <th>NF</th>
              <th>Empresa</th>
              <th>Cliente</th>
              <th>Transportadora</th>
              <th>Status</th>
              <th>
                <button onClick={() => handleSort('shippedAt')} className="flex items-center uppercase hover:text-slate-800">
                  Envio<SortIcon col="shippedAt" />
                </button>
              </th>
              <th>
                <button onClick={() => handleSort('estimatedDelivery')} className="flex items-center uppercase hover:text-slate-800">
                  Previsão<SortIcon col="estimatedDelivery" />
                </button>
              </th>
              <th />
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr
                key={order.id}
                className="cursor-pointer"
                onClick={() => onViewDetails(order)}
                title="Ver detalhes"
              >
                <td className="font-mono font-medium text-slate-900">
                  {/* o número da NF abre o DANFE do Bling numa aba nova: o link é público (tem chave de acesso),
                      então abre em qualquer navegador, sem login na empresa certa (José, 11/12/2026) */}
                  {order.nfNumber && order.linkDanfe?.startsWith('https://') ? (
                    <a
                      href={order.linkDanfe}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      title="Abrir o DANFE desta nota no Bling"
                      className="text-blue-700 hover:underline"
                    >
                      {order.nfNumber}
                    </a>
                  ) : (order.nfNumber ?? '—')}
                </td>
                <td>
                  {order.senderCnpj ? (() => {
                    const company = SENDER_COMPANIES.find((c) => c.cnpj === order.senderCnpj)
                    return (
                      <span className={`text-xs font-medium px-1.5 py-0.5 rounded-lg ${company?.color ?? 'bg-slate-100 text-slate-700'}`}>
                        {company?.name ?? order.senderCnpj}
                      </span>
                    )
                  })() : '—'}
                </td>
                <td>
                  <div className="flex items-center gap-1.5">
                    {order.recipientCnpj ? (
                      <button
                        title={`Copiar CNPJ/CPF: ${order.recipientCnpj}`}
                        onClick={(e) => { e.stopPropagation(); copyCnpj(order.id, order.recipientCnpj!) }}
                        className="font-medium text-slate-900 hover:text-primaria-600 text-left transition-colors"
                      >
                        {copiedCnpjId === order.id ? (
                          <span className="text-xs font-medium text-primaria-600">CNPJ COPIADO</span>
                        ) : order.customerName}
                      </button>
                    ) : (
                      <p className="font-medium text-slate-900">{order.customerName}</p>
                    )}
                    {order.customerPhone && (
                      <button
                        title={`Copiar número: ${order.customerPhone}`}
                        onClick={(e) => { e.stopPropagation(); copyPhone(order.id, order.customerPhone!) }}
                        className="flex-shrink-0 text-emerald-500 hover:text-emerald-600"
                      >
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4">
                          <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z"/>
                          <path d="M12 0C5.373 0 0 5.373 0 12c0 2.123.555 4.112 1.527 5.836L.057 23.487l5.773-1.516A11.945 11.945 0 0012 24c6.627 0 12-5.373 12-12S18.627 0 12 0zm0 22c-1.891 0-3.659-.494-5.192-1.358l-.372-.222-3.427.9.916-3.343-.243-.386A9.937 9.937 0 012 12C2 6.477 6.477 2 12 2s10 4.477 10 10-4.477 10-10 10z"/>
                        </svg>
                      </button>
                    )}
                    {copiedId === order.id && (
                      <span className="text-xs font-medium text-emerald-600 whitespace-nowrap">COPIADO</span>
                    )}
                  </div>
                  {order.customerEmail && (
                    <a
                      href={`mailto:${order.customerEmail}`}
                      onClick={(e) => e.stopPropagation()}
                      className="text-xs text-primaria-500 hover:text-primaria-700 hover:underline"
                    >
                      {order.customerEmail}
                    </a>
                  )}
                </td>
                <td>
                  {order.carrier ? (
                    <span className={`text-slate-700 ${!order.carrier.active ? 'opacity-60' : ''}`}>
                      {order.carrier.name}
                      {!order.carrier.active && <span className="ml-1 text-xs text-slate-400">(inativa)</span>}
                    </span>
                  ) : (
                    <span className="text-xs text-amber-600 font-medium">A definir</span>
                  )}
                </td>
                <td>
                  <div
                    className="cursor-pointer"
                    onClick={() => onViewDetails(order)}
                    title="Ver detalhes"
                  >
                    <StatusBadge
                      status={order.status} hasOccurrence={order.hasOccurrence} lastTracking={order.lastTracking}
                      devolucao={order.tipoEnvio === 'DEVOLUCAO' ? {
                        semRastreio: !order.carrier || order.carrier.trackingSystem === 'NONE',
                        parada: order.status === 'PENDING' && !!order.nfIssuedAt
                          && Date.now() - new Date(order.nfIssuedAt).getTime() > DIAS_DEVOLUCAO_PARADA * 86400000,
                      } : undefined}
                    />
                    {order.tipoEnvio !== 'VENDA' && order.naturezaOperacao && (
                      <p className="mt-1 text-xs text-slate-500">{order.naturezaOperacao}</p>
                    )}
                  </div>
                </td>
                <td className="text-slate-600">{formatDate(order.shippedAt)}</td>
                <td>
                  {order.estimatedDelivery ? (
                    <span className={
                      order.status !== 'DELIVERED' && order.status !== 'CANCELLED' &&
                      new Date(order.estimatedDelivery) < today
                        ? 'text-orange-600 font-medium'
                        : 'text-slate-600'
                    }>
                      {formatDate(order.estimatedDelivery)}
                      {order.status !== 'DELIVERED' && order.status !== 'CANCELLED' &&
                       new Date(order.estimatedDelivery) < today && (() => {
                        const dias = Math.floor((today.getTime() - new Date(order.estimatedDelivery).setHours(0,0,0,0)) / 86400000)
                        return (
                          <span className={`ml-1 ${seloTom(TOM_ATRASADO)}`}>
                            {dias}d atraso
                          </span>
                        )
                       })()}
                    </span>
                  ) : (
                    <span className="text-slate-600">—</span>
                  )}
                </td>
                <td className="text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                  {(() => {
                    const url = getTrackingUrl(order)
                    return url ? (
                      <a
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn-outline btn-sm"
                      >
                        Rastreio
                      </a>
                    ) : null
                  })()}
                  {onAbrirPendencia && (
                    <button
                      className="btn-ghost btn-sm ml-1 px-2"
                      title="Mais opções"
                      aria-label="Mais opções"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => abrirMenu(order, e.currentTarget)}
                    >
                      ⋮
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {menu && onAbrirPendencia && (
          <div
            ref={menuRef}
            className="fixed z-50 w-44 rounded-lg border border-slate-200 bg-white py-1 text-left shadow-lg"
            style={{ top: menu.y, right: menu.x }}
          >
            <button
              className="block w-full px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-50"
              onClick={() => { const o = menu.order; setMenu(null); onAbrirPendencia(o) }}
            >
              🛠 Abrir pendência
            </button>
          </div>
        )}
      </div>

      {/* Pagination */}
      {meta && meta.totalPages > 1 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
          <p className="text-sm text-slate-500">
            {(meta.page - 1) * meta.limit + 1}–{Math.min(meta.page * meta.limit, meta.total)} de{' '}
            {meta.total} pedidos
          </p>
          <div className="flex gap-1">
            <button
              className="btn-secondary btn-sm"
              disabled={meta.page === 1}
              onClick={() => onPageChange(meta.page - 1)}
            >
              ‹ Anterior
            </button>
            {Array.from({ length: Math.min(meta.totalPages, 7) }, (_, i) => i + 1).map((p) => (
              <button
                key={p}
                onClick={() => onPageChange(p)}
                className={`${p === meta.page ? 'btn-primary' : 'btn-ghost'} btn-sm w-8 px-0`}
              >
                {p}
              </button>
            ))}
            <button
              className="btn-secondary btn-sm"
              disabled={meta.page === meta.totalPages}
              onClick={() => onPageChange(meta.page + 1)}
            >
              Próximo ›
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
