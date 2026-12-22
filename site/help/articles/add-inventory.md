---
title: How to add a vehicle, scan a VIN or import inventory from a CSV
audience: public
group: Add inventory
who: For anyone stocking the lot. Add one vehicle by hand or bring in several vehicles from a spreadsheet.
deploy: 2026-12
related: getting-started, work-a-lead, pencil-a-deal
---
## Add one vehicle

1. In Inventory, choose + Add vehicle.
   ![Inventory with Import CSV and + Add vehicle](img/add-inventory-lot.png)
2. Enter the 17-character VIN in Vehicle identity. On a phone, you can [scan the barcode](#scan-the-barcode) instead.
   ![VIN field beside Scan VIN and Decode VIN, with stock number L104 below](img/add-inventory-identity.png)
3. Enter a unique stock number.
4. Fill in the year, make and model. If you use Decode VIN, check the details against the vehicle.
5. Check the status and date in Stock & pricing.
   ![Stock and pricing for an available Accord with mileage, list price and acquisition cost](img/add-inventory-pricing.png)
6. Enter the list price and acquisition cost in dollars.
7. Choose Add vehicle at the bottom of the form.
   ![Add vehicle beside Cancel](img/add-inventory-save.png)
8. Return to Inventory to check the stock number under the vehicle name.
   ![The saved Honda Accord listed under L104](img/add-inventory-saved.png)

## Scan the barcode

1. Choose Scan VIN beside the VIN field.
2. Allow camera access when prompted.
3. Point the camera at the VIN barcode on the windshield or door jamb.
4. Compare the number on screen with the plate. Choose Scan again if they differ.
   ![Scanned VIN awaiting confirmation with Use this VIN and Scan again](img/add-inventory-confirm.png)
5. Choose Use this VIN to fill the field. Continue with the stock number above.

If the camera is unavailable, choose Type it instead. Photograph the plate instead lets you refer to a photo while you type.
   ![Camera access message with the photo and typing options](img/add-inventory-scanner.png)

## Import a spreadsheet

1. Save your spreadsheet as a CSV with one row per vehicle. Use headings such as vin, stockNumber, year, make, model, cost and listPrice. Prices and costs are in dollars.
2. In Inventory, choose Import CSV.
3. Select your file under Vehicle CSV. Leave stock numbers blank if you want freeDMS to assign them.
4. Choose Preview import. Nothing has been added yet.
   ![Vehicle CSV and preview showing the status of each row and the import button](img/add-inventory-csv.png)
5. Review the row statuses. If you correct the file, select it again for a fresh preview.
6. Choose Import with the number of valid vehicles shown. Duplicate rows are skipped.
