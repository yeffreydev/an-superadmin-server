import { Module } from '@nestjs/common';
import { TenantsModule } from '../tenants/tenants.module';
import { FinanceController } from './finance.controller';
import { FinanceRecordsController } from './finance-records.controller';
import { BusinessOverviewController } from './business-overview.controller';
import { FinanceService } from './finance.service';

@Module({
  imports: [TenantsModule],
  controllers: [FinanceController, FinanceRecordsController, BusinessOverviewController],
  providers: [FinanceService],
  exports: [FinanceService],
})
export class FinanceModule {}
