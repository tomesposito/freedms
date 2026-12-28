---
title: How to switch from another DMS and check your import totals
audience: public
group: Getting started
who: For workspace administrators moving inventory, customers, leads and open deals into freeDMS.
deploy: 2026-12
related: add-inventory, work-a-lead, pencil-a-deal
---
## Prepare your exports

Export one type of record per CSV file, with column headings. How many data rows fit in one file depends on the record type:

- Inventory: up to 47 rows per file.
- Customers: up to 32 rows per file.
- Leads: up to 32 rows per file.
- Open deals: up to 32 rows per file. Deals already marked sold take more room, so keep those files smaller.

Split a larger export into files under these sizes, one type at a time. If a file is still too large, freeDMS says so at preview, before anything is imported. Keep the old system’s record count and any dollar totals for each file.

Start with Inventory and Customers. Keep the old customer IDs so later files can link to those customers. Import Leads before Open deals that reference them. Include a customer reference and a VIN or stock number on each open deal.

## Upload one file

1. Open Inventory and choose Import CSV. On Import inventory, choose Switch from another DMS at the top right.
   ![Import inventory with the Switch from another DMS button outlined](img/switch-from-another-dms-start-annotated.png)
2. Choose the Export type and CSV file. Enter the Expected record count from the old system for this file.
3. For inventory, enter Total vehicle cost. For open deals, enter Total open deal amount. Use dollars in the file and on the form. Each deal amount becomes the price on its working pencil.
4. Choose Preview import. You can still correct the file or column matches before importing.

## Check the preview and approve

1. Under Review column mapping, compare each CSV header with the suggested freeDMS field. For an Unmapped or Ambiguous column, choose a field or Skip this column. Use each field only once. Choose Update preview after changing a match.
2. Read Reasons and changes for each row. Expand Mapped values to check the result. In this example, freeDMS removed the dashes from phone numbers and skipped row four because the customer name was missing.
   ![Customer column matches and preview showing three ready rows and one skipped row](img/switch-from-another-dms-preview.png)
3. Check Projected reconciliation. If you expected all four customers, correct the name in the CSV, select the corrected file and preview it again.
4. When the Ready count looks right, choose Approve and import for that number of records. Skipped rows stay out. If every row was skipped, you can choose Save report for skipped rows.

## Compare the two systems

The Parallel-run report compares the totals you entered with what freeDMS imported. Check Record count and, for inventory or open deals, the dollar total. Each measure shows Match or Mismatch.

![Parallel-run report comparing four expected customers with three imported and one skipped](img/switch-from-another-dms-report.png)

For a Mismatch, expand the dated entry to check the column mapping and individual rows. Here, approving the three ready rows left one customer to fix. After approval, put only the missing customer in a new file to avoid resubmitting the other three.

Return to Import history and parallel-run report to open one import by date or choose View full report for totals across imports by export type. Choose Download JSON to keep a copy.
