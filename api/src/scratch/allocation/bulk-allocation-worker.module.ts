import { Module } from '@nestjs/common';
import { ScratchAllocationService } from './scratch-allocation.service';
import { ScratchBulkAllocationService } from './bulk-allocation.service';

/**
 * WORKER-ONLY (gifsy-exports job): provides ScratchBulkAllocationService (+ the single-allocation service it applies
 * every row through) for the `scratch-bulk-allocation` export kind WITHOUT the HTTP controllers. PrismaService comes
 * from the worker's @Global module; ExportsService is optional (the run never queues anything). Never import this into
 * AppModule.
 */
@Module({
  providers: [ScratchAllocationService, ScratchBulkAllocationService],
  exports: [ScratchBulkAllocationService],
})
export class ScratchBulkAllocationWorkerModule {}
