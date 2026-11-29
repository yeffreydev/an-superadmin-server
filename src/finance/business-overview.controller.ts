import { Controller, Get, OnModuleDestroy, UseGuards } from '@nestjs/common';
import { Pool } from 'pg';
import { appConfig } from '../config';
import { SuperadminGuard } from '../auth/auth.guard';

const num = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

/** Every money movement of every association as (tenant, date, kind, amount). */
const FLOWS = `
  SELECT "tenantId" t, date, 'capital' k, amount v FROM "LoanPayment" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'interes', COALESCE(interest,0) FROM "LoanPayment" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'acciones', quantity*price FROM "UserStock" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'ahorros', amount FROM "Deposits" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'fondos', amount FROM "SocialFundsIncomes" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'otros', amount FROM "OtherIncomes" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'prestamos', -amount FROM "Loan" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'retiros', -amount FROM "Withdrawals" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'utilidades', -amount FROM "Dividends" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'gastos', -amount FROM "AdministrativeExpenses" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'gastos', -amount FROM "OtherExpenses" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'gastos', -amount FROM "DepositorPayouts" WHERE "deletedAt" IS NULL
  UNION ALL SELECT "tenantId", date, 'fondos_egr', -amount FROM "SocialFundsExpenses" WHERE "deletedAt" IS NULL`;

/**
 * `GET /business-overview`: the Aquí Nace business as a whole, summed over
 * every association. Read-only figures; no per-association actions.
 */
@Controller('business-overview')
@UseGuards(SuperadminGuard)
export class BusinessOverviewController implements OnModuleDestroy {
  private readonly pool = new Pool({ connectionString: appConfig.ACAS_DATABASE_URL });

  async onModuleDestroy() {
    await this.pool.end();
  }

  @Get()
  async overview() {
    const q = <T = any>(sql: string) => this.pool.query<T>(sql).then((r) => r.rows);

    const [tenants, totals, monthly, members, loans, runs, users] = await Promise.all([
      q(`SELECT id, active, "createdAt" FROM tenants`),
      q(`SELECT t, k, SUM(v) v FROM (${FLOWS}) f GROUP BY 1, 2`),
      q(`SELECT to_char(date_trunc('month', date AT TIME ZONE 'UTC' AT TIME ZONE 'America/Lima'), 'YYYY-MM') m, k, SUM(v) v
           FROM (${FLOWS}) f
          WHERE date >= date_trunc('month', now()) - interval '11 months'
          GROUP BY 1, 2`),
      q(`SELECT u."tenantId" t, COUNT(*) FILTER (WHERE u."retiredAt" IS NULL) active, COUNT(*) total
           FROM "User" u JOIN "Role" r ON r.id = u."roleId"
          WHERE u."deletedAt" IS NULL AND r.name = 'Partner' GROUP BY 1`),
      q(`SELECT "tenantId" t, COUNT(*) FILTER (WHERE status <> 'PAID') active,
                COALESCE(SUM(balance) FILTER (WHERE status <> 'PAID'),0) balance, COUNT(*) total, SUM(amount) granted
           FROM "Loan" WHERE "deletedAt" IS NULL GROUP BY 1`),
      q(`SELECT "tenantId" t, COUNT(*) total, MAX("startAt") last
           FROM "ScheduleRun" WHERE "deletedAt" IS NULL GROUP BY 1`),
      q(`SELECT to_char(date_trunc('month', u."createdAt"), 'YYYY-MM') m, COUNT(*) n
           FROM "User" u JOIN "Role" r ON r.id = u."roleId"
          WHERE u."deletedAt" IS NULL AND r.name = 'Partner' GROUP BY 1`),
    ]);

    const live = new Set(tenants.map((t: any) => t.id));
    const sum = (rows: any[], f: (r: any) => number) =>
      rows.filter((r) => live.has(r.t)).reduce((a, r) => a + f(r), 0);
    const tot: Record<string, number> = {};
    const cashBy: Record<string, number> = {};
    for (const r of totals) {
      if (!live.has(r.t)) continue;
      tot[r.k] = (tot[r.k] ?? 0) + Number(r.v);
      cashBy[r.t] = (cashBy[r.t] ?? 0) + Number(r.v);
    }
    const cash = Object.values(cashBy).reduce((a, b) => a + b, 0);
    const portfolio = sum(loans, (r) => Number(r.balance));
    const withData = Object.keys(cashBy).length;

    const months: string[] = [];
    const now = new Date();
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    const byMonth: Record<string, Record<string, number>> = Object.fromEntries(months.map((m) => [m, {}]));
    for (const r of monthly) if (byMonth[r.m]) byMonth[r.m][r.k] = num(r.v);
    const newMembers: Record<string, number> = Object.fromEntries(users.map((u: any) => [u.m, Number(u.n)]));
    const newTenants: Record<string, number> = {};
    for (const t of tenants) {
      const d = new Date(t.createdAt);
      const m = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      newTenants[m] = (newTenants[m] ?? 0) + 1;
    }

    return {
      kpis: {
        tenants: tenants.length,
        tenantsActive: tenants.filter((t: any) => t.active).length,
        tenantsWithData: withData,
        members: sum(members, (r) => Number(r.active)),
        membersTotal: sum(members, (r) => Number(r.total)),
        // Everything the associations hold: money lent out plus money in hand.
        managedCapital: num(portfolio + cash),
        portfolio: num(portfolio),
        cash: num(cash),
        shareCapital: num(tot.acciones ?? 0),
        savings: num((tot.ahorros ?? 0) + (tot.retiros ?? 0)),
        interestEarned: num(tot.interes ?? 0),
        dividendsPaid: num(-(tot.utilidades ?? 0)),
        loansGranted: num(sum(loans, (r) => Number(r.granted))),
        loansActive: sum(loans, (r) => Number(r.active)),
        loansTotal: sum(loans, (r) => Number(r.total)),
        assemblies: sum(runs, (r) => Number(r.total)),
      },
      series: months.map((m) => {
        const x = byMonth[m];
        return {
          month: m,
          loansGranted: num(-(x.prestamos ?? 0)),
          interest: x.interes ?? 0,
          shares: x.acciones ?? 0,
          capital: x.capital ?? 0,
          newMembers: newMembers[m] ?? 0,
          newTenants: newTenants[m] ?? 0,
        };
      }),
    };
  }
}
