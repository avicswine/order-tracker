import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ordersApi } from '../lib/api'
import { SummaryCards } from '../components/orders/SummaryCards'
import { OrderFiltersBar } from '../components/orders/OrderFilters'
import { OrderTable } from '../components/orders/OrderTable'
import { OrderDetailModal } from '../components/orders/OrderDetailModal'
import { OrderFormModal } from '../components/orders/OrderFormModal'
import { BlingSync } from '../components/orders/BlingSync'
import { AbrirPendenciaModal } from '../components/orders/AbrirPendenciaModal'
import { useAuth } from '../contexts/AuthContext'
import type { Order, OrderFilters } from '../types'

export function OrdersPage() {
  const { user } = useAuth()
  const isAdmin = user?.role === 'ADMIN'
  const [filters, setFilters] = useState<OrderFilters>(() => {
    const start = new Date()
    start.setDate(start.getDate() - 20)
    return { page: 1, sortBy: 'shippedAt', sortOrder: 'desc', nfStartDate: start.toISOString().slice(0, 10) }
  })
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [pendenciaDoPedido, setPendenciaDoPedido] = useState<Order | null>(null)

  const { data, isLoading } = useQuery({
    queryKey: ['orders', filters],
    queryFn: () => ordersApi.list(filters),
  })

  return (
    <div className="pagina">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="pagina-titulo">Pedidos</h1>
          <p className="pagina-subtitulo">Gerencie e rastreie todos os pedidos</p>
        </div>
        <div className="flex items-center gap-3">
          {isAdmin && <BlingSync />}
          {isAdmin && (
            <button className="btn-primary" onClick={() => setShowForm(true)}>
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              Novo Pedido
            </button>
          )}
        </div>
      </div>

      {/* Summary */}
      <SummaryCards
        filters={filters}
        onFilter={(partial) => setFilters((f) => ({ ...f, ...partial, page: 1 }))}
      />

      {/* Table */}
      <div className="card space-y-4 p-4 sm:p-6">
        <OrderFiltersBar filters={filters} onChange={setFilters} />
        <OrderTable
          orders={data?.data ?? []}
          isLoading={isLoading}
          onViewDetails={setSelectedOrder}
          meta={data?.meta}
          onPageChange={(page) => setFilters((f) => ({ ...f, page }))}
          sortBy={filters.sortBy}
          sortOrder={filters.sortOrder}
          onSortChange={(sortBy, sortOrder) => setFilters((f) => ({ ...f, sortBy, sortOrder, page: 1 }))}
          onAbrirPendencia={isAdmin ? setPendenciaDoPedido : undefined}
        />
      </div>

      {/* Modals */}
      <OrderDetailModal
        order={selectedOrder}
        onClose={() => setSelectedOrder(null)}
      />
      <OrderFormModal
        open={showForm}
        onClose={() => setShowForm(false)}
      />
      {pendenciaDoPedido && (
        <AbrirPendenciaModal order={pendenciaDoPedido} onClose={() => setPendenciaDoPedido(null)} />
      )}
    </div>
  )
}
