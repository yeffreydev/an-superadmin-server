import { Controller, Get, NotFoundException, OnModuleDestroy, Param, UseGuards } from '@nestjs/common';
import { Pool } from 'pg';
import { appConfig } from '../config';
import { SuperadminGuard } from '../auth/auth.guard';

const UUID = /^[0-9a-f-]{36}$/i;
const num = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * Read-only financial dashboard of one association:
 * `GET /finance-records/:tenantId/dashboard`.
 *
 * The superadmin only looks: every operation on an association's books is
 * done from that association's own app.
 */
@Controller('finance-records/:tenantId')
@UseGuards(SuperadminGuard)
export class FinanceRecordsController implements OnModuleDestroy {
  private readonly pool = new Pool({ connectionString: appConfig.ACAS_DATABASE_URL });

  async onModuleDestroy() {
    await this.pool.end();
  }

  @Get('dashboard')
  async dashboard(@Param('tenantId') tenantId: string) {
    if (!UUID.test(tenantId)) throw new NotFoundException('Asociación no encontrada');
    const q = <T = any>(sql: string) => this.pool.query<T>(sql, [tenantId]).then((r) => r.rows);

    const [tenant] = await q(`SELECT id, code, name, currency, "createdAt" FROM tenants WHERE id = $1`);
    if (!tenant) throw new NotFoundException('Asociación no encontrada');

    const [bank] = await q(
      `SELECT b.name, b."loanInterestRate", b."memberOrder",
              (SELECT price FROM "Stock" s WHERE s."tenantId" = $1 AND s."deletedAt" IS NULL ORDER BY s."createdAt" LIMIT 1) AS "sharePrice"
         FROM "BankIdentity" b WHERE b."tenantId" = $1 LIMIT 1`,
    );

    // Every money movement as (month, kind, amount); income positive.
    const flows = `
      SELECT date, 'capital' k, amount v FROM "LoanPayment" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'interes', COALESCE(interest,0) FROM "LoanPayment" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'acciones', quantity*price FROM "UserStock" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'ahorros', amount FROM "Deposits" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'fondos', amount FROM "SocialFundsIncomes" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'otros', amount FROM "OtherIncomes" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'prestamos', -amount FROM "Loan" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'retiros', -amount FROM "Withdrawals" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'utilidades', -amount FROM "Dividends" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'gastos', -amount FROM "AdministrativeExpenses" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'gastos', -amount FROM "OtherExpenses" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'gastos', -amount FROM "DepositorPayouts" WHERE "tenantId"=$1 AND "deletedAt" IS NULL
      UNION ALL SELECT date, 'fondos_egr', -amount FROM "SocialFundsExpenses" WHERE "tenantId"=$1 AND "deletedAt" IS NULL`;

    const [totals, monthly, members, loans, runs, funds] = await Promise.all([
      q(`SELECT k, SUM(v) v FROM (${flows}) f GROUP BY k`),
      q(`SELECT to_char(date_trunc('month', date AT TIME ZONE 'UTC' AT TIME ZONE 'America/Lima'), 'YYYY-MM') m, k, SUM(v) v
           FROM (${flows}) f
          WHERE date >= date_trunc('month', now()) - interval '11 months'
          GROUP BY 1, 2`),
      q(`SELECT u.id, u.name, u.lastname, u."createdAt", u."sortOrder", u."retiredAt",
                COALESCE((SELECT SUM(quantity) FROM "UserStock" s WHERE s."userId"=u.id AND s."deletedAt" IS NULL),0) shares,
                COALESCE((SELECT SUM(balance) FROM "Loan" l WHERE l."userId"=u.id AND l."deletedAt" IS NULL AND l.status <> 'PAID'),0) debt,
                (SELECT COUNT(*) FROM "Loan" l WHERE l."userId"=u.id AND l."deletedAt" IS NULL AND l.status <> 'PAID') loans,
                COALESCE((SELECT SUM(amount) FROM "Deposits" d WHERE d."userId"=u.id AND d."deletedAt" IS NULL),0)
                  - COALESCE((SELECT SUM(amount) FROM "Withdrawals" w WHERE w."userId"=u.id AND w."deletedAt" IS NULL),0) savings
           FROM "User" u JOIN "Role" r ON r.id=u."roleId"
          WHERE u."tenantId"=$1 AND u."deletedAt" IS NULL AND r.name='Partner'`),
      q(`SELECT COUNT(*) FILTER (WHERE status <> 'PAID') active, COALESCE(SUM(balance) FILTER (WHERE status <> 'PAID'),0) balance,
                COUNT(*) total
           FROM "Loan" WHERE "tenantId"=$1 AND "deletedAt" IS NULL`),
      q(`SELECT COUNT(*) total, MAX("startAt") last, MIN("startAt") first
           FROM "ScheduleRun" WHERE "tenantId"=$1 AND "deletedAt" IS NULL`),
      q(`SELECT t.name,
                COALESCE((SELECT SUM(amount) FROM "SocialFundsIncomes" i WHERE i."socialFundsId"=t.id AND i."deletedAt" IS NULL),0)
                - COALESCE((SELECT SUM(amount) FROM "SocialFundsExpenses" e WHERE e."socialFundsId"=t.id AND e."deletedAt" IS NULL),0) balance
           FROM "SocialFundsType" t WHERE t."tenantId"=$1 AND t."deletedAt" IS NULL`),
    ]);

    const tot: Record<string, number> = {};
    for (const r of totals) tot[r.k] = num(r.v);
    const cash = num(Object.values(tot).reduce((a, b) => a + b, 0));

    // Last 12 months, oldest first, with every month present.
    const months: string[] = [];
    const now = new Date();
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    const byMonth: Record<string, Record<string, number>> = Object.fromEntries(months.map((m) => [m, {}]));
    for (const r of monthly) if (byMonth[r.m]) byMonth[r.m][r.k] = num(r.v);
    const series = months.map((m) => {
      const x = byMonth[m];
      const income = num(Object.values(x).filter((v) => v > 0).reduce((a, b) => a + b, 0));
      const expense = num(-Object.values(x).filter((v) => v < 0).reduce((a, b) => a + b, 0));
      return {
        month: m,
        capital: x.capital ?? 0,
        interest: x.interes ?? 0,
        shares: x.acciones ?? 0,
        loansGranted: -(x.prestamos ?? 0),
        income,
        expense,
      };
    });

    const mode = bank?.memberOrder ?? 'REGISTRATION';
    const coll = new Intl.Collator('es', { sensitivity: 'base' });
    const byDate = (a: any, b: any) => +new Date(a.createdAt) - +new Date(b.createdAt);
    members.sort((a: any, b: any) =>
      mode === 'CUSTOM'
        ? (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9) || byDate(a, b)
        : mode === 'NAME'
          ? coll.compare(`${a.name} ${a.lastname}`, `${b.name} ${b.lastname}`)
          : mode === 'LASTNAME'
            ? coll.compare(`${a.lastname} ${a.name}`, `${b.lastname} ${b.name}`)
            : byDate(a, b),
    );
    const price = Number(bank?.sharePrice) || 0;

    return {
      tenant: { id: tenant.id, code: tenant.code, name: bank?.name || tenant.name || tenant.code, currency: tenant.currency },
      loanInterestRate: Number(bank?.loanInterestRate) || 0,
      sharePrice: price,
      kpis: {
        members: members.filter((m: any) => !m.retiredAt).length,
        retired: members.filter((m: any) => m.retiredAt).length,
        shares: members.reduce((a: number, m: any) => a + Number(m.shares), 0),
        shareCapital: num(tot.acciones ?? 0),
        loansActive: Number(loans[0]?.active) || 0,
        loansTotal: Number(loans[0]?.total) || 0,
        portfolio: num(loans[0]?.balance),
        savings: num((tot.ahorros ?? 0) + (tot.retiros ?? 0)),
        cash,
        interestEarned: num(tot.interes ?? 0),
        dividendsPaid: num(-(tot.utilidades ?? 0)),
        assemblies: Number(runs[0]?.total) || 0,
        firstAssembly: runs[0]?.first ?? null,
        lastAssembly: runs[0]?.last ?? null,
      },
      funds: funds.map((f: any) => ({ name: f.name, balance: num(f.balance) })),
      series,
      members: members.map((m: any) => ({
        id: m.id,
        name: `${m.lastname}, ${m.name}`.trim(),
        shares: Number(m.shares),
        shareValue: num(Number(m.shares) * price),
        debt: num(m.debt),
        loans: Number(m.loans),
        savings: num(m.savings),
        retired: !!m.retiredAt,
      })),
    };
  }
}
