-- AlterTable
ALTER TABLE "pendencias" ADD COLUMN "mlPackId" TEXT,
ADD COLUMN "clienteDocumento" TEXT;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN "pendenciaId" TEXT;

-- CreateIndex
CREATE INDEX "pendencias_clienteDocumento_status_idx" ON "pendencias"("clienteDocumento", "status");

-- CreateIndex
CREATE INDEX "orders_pendenciaId_idx" ON "orders"("pendenciaId");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_pendenciaId_fkey" FOREIGN KEY ("pendenciaId") REFERENCES "pendencias"("id") ON DELETE SET NULL ON UPDATE CASCADE;
