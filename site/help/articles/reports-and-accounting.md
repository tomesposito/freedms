---
title: How to export reports, post payments and reconcile a bank statement
audience: public
group: Reports and accounting
who: For managers and bookkeepers reviewing store results, recording bills and receipts, and matching bank activity to the register.
deploy: 2026-12
related: service-and-parts, reconditioning, deal-jacket
---
## Run a report or download a CSV

1. Under Back office, choose Reports.
2. Set From and To. Both dates are included in UTC.
3. Choose Apply. Use Clear to remove the dates.
   ![Reports with a December range and the inventory cost breakdown for stock L104](img/reports-and-accounting-range.png)
4. Find the figures you need. Inventory and Lead pipeline show current snapshots. Inventory turn, F&I metrics and Sales help you review sales activity over the period.
5. For shop results, check Technician metrics and Fixed operations. Use Departmental report to compare departments.
   ![Fixed operations shows one counter sale totaling $12](img/reports-and-accounting-fixed.png)
6. Check the forecasts under Inventory days-supply trend, Service demand by weekday and Parts reorder forecast. A new store may need more history before an estimate appears.
   ![Parts reorder forecast showing how much history is needed](img/reports-and-accounting-forecast.png)
7. Choose Export CSV in the section you want, where offered.
8. For the QuickBooks bridge, choose Download accounting CSV under Accounting export.
   ![Accounting export with Download accounting CSV](img/reports-and-accounting-bridge.png)

## Save a custom report

1. Under Custom reports, choose a Dataset. For example, choose inventory to see costs by vehicle status.
2. Select the Columns you want. For this example, keep status, reconTotal, totalCost and count.
3. Set Group by to status for one row per status. Leave None for individual records.
4. Set the custom report’s own From and To dates if needed. Inventory uses the date stocked.
5. Choose Run.
   ![Custom inventory report grouped by status showing one car in recon and $4,285 in total cost](img/reports-and-accounting-custom.png)
6. Choose Export CSV to download the results.
7. To reuse the setup, enter a Report name.
8. Choose Save current definition.
9. Next time, choose Run beside the name in Saved reports.
   ![Cost by inventory status listed under Saved reports with Run](img/reports-and-accounting-saved.png)

## Review the general ledger

1. Under Back office, choose Accounting. General ledger opens first.
   ![Accounting navigation, journal filters and Trial balance for period](img/reports-and-accounting-ledger.png)
2. Set From and To for the period.
3. To narrow the journal, choose a Journal account or enter a Journal deal ID.
4. Choose Apply filters.
5. Review Trial balance for period, Departmental statements and Commissions for period. All-account balances · all dates shows balances across periods.
6. Look up an account code in Chart of accounts.
7. Find the matching debits and credits in Journal.
   ![Journal entries for a $36 vendor bill and the payment by check](img/reports-and-accounting-journal.png)

## Enter a bill or receivable

Amounts here are in whole cents. Enter 3600 for $36.00. Check the aging totals and open items first. Sold-deal balances already appear in Accounts receivable.

1. In Accounting, choose Accounts payable for money you owe or Accounts receivable for money owed to you.
2. Under Enter vendor bill, enter the Vendor / supplier. For a new receivable, enter the Customer / lender under Enter receivable.
   ![Enter vendor bill for Valley Auto Supply with the invoice, amount and due date](img/reports-and-accounting-bill.png)
3. Enter the Invoice / reference.
4. Fill in Amount (cents).
5. Set the Due date.
6. Select the Inventory / recon / expense account for a bill or the Income account for a receivable.
   ![Accounts receivable aging and the Enter receivable form with Income account](img/reports-and-accounting-receivable.png)
7. Choose Post bill or Post receivable. The entry posts today.

## Record a payment

If an account is missing, open Cash & bank. Under Add bank account, enter its GL code and Bank account name. Choose Add account.

1. In Accounts payable or Accounts receivable, choose Record payment beside the open item.
2. Check Amount (cents). For a partial payment, enter only the amount paid.
3. Choose the Cash / bank account.
4. Enter a Payment reference.
   ![Payment for Valley Auto Supply with the cash account and check number](img/reports-and-accounting-payment.png)
5. Choose Post payment.
6. Open Cash & bank to check the register. It lists cash journal entries, including payments and reversals.
   ![Cash and bank register with the $36 payment and Add bank account form](img/reports-and-accounting-cash.png)

## Start a statement period

1. In Accounting, choose Bank reconciliation.
2. Check the periods listed for your account. Choose a date range to return to an existing statement.
   ![Bank reconciliation with an open November statement and Start statement period below](img/reports-and-accounting-list.png)
3. For a new period, select the Bank account under Start statement period.
4. Set From and Through to completed days. After the first period, start the day after the last reconciled period ends.
5. Enter Opening balance (cents). Start at zero for the first period. After that, use the previous closing balance.
6. Enter Closing balance (cents) from the statement.
   ![First statement period with a zero opening balance and 25000 cents at closing](img/reports-and-accounting-period.png)
7. Choose Start period.

## Preview and import a bank CSV

Prepare a CSV with this exact header row.

> id,date,description,amountCents

Use a unique bank transaction ID for each row. Enter a date within the period as YYYY-MM-DD. Enter deposits as positive cents and withdrawals as negative cents. For example, DEP106,2026-11-24,Customer deposit,25000 records a $250 deposit.

1. On the open statement, choose your CSV file under Import statement CSV.
2. Choose Preview CSV.
   ![Preview CSV shows a valid $250 deposit, zero errors and zero duplicates above Confirm import](img/reports-and-accounting-preview.png)
3. Review each amount and date. If you see errors or duplicate bank IDs, correct the file and preview it again.
4. Choose Confirm import when the preview shows valid rows and no errors or duplicates.

For a single entry, use Add statement line instead. Fill in the bank transaction ID, date, description and signed amount in cents. Choose Add line.

## Match the statement and close the period

1. For each statement line, select the corresponding register entry under Match. Check Register through period end if you can’t find a payment or deposit.
   ![The imported deposit is still Unmatched even though the statement arithmetic difference is zero](img/reports-and-accounting-match.png)
2. If you mistyped the closing balance, enter the statement amount in Correct closing balance (cents).
3. Choose Save closing balance after a correction.
   ![Save closing balance and a disabled Mark reconciled while a deposit remains unmatched](img/reports-and-accounting-close.png)
4. Check that Unmatched difference, Statement arithmetic difference and Unmatched statement lines are all zero.
5. Choose Mark reconciled.
